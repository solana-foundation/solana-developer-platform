import { type Action, isActionInReleaseChannel } from "@sdp/types/actions";
import { RAMP_PROVIDERS } from "@sdp/types/provider-access";
import {
  PAYMENT_SYNCED_KINDS,
  PAYMENT_TRANSACTION_KINDS,
  PAYMENT_UNCOUNTED_KINDS,
  type PaymentTransactionKind,
  UNIFIED_TRANSACTION_SDP_MODULES,
  type UnifiedTransactionModule,
  type UnifiedTransactionStatus,
} from "@sdp/types/unified-transactions";
import type { Context } from "hono";
import { z } from "zod";
import { getDb } from "@/db/client";
import { createPostgresUnifiedTransactionsRepository } from "@/db/repositories/unified-transactions.repository.postgres";
import { getAuth } from "@/lib/auth";
import { missingAction } from "@/lib/errors";
import { moduleNotAvailable } from "@/lib/private-preview";
import { success } from "@/lib/response";
import { callerMayPerform } from "@/middleware/require-action";
import { isModuleInChannel, isRampProviderInChannel } from "@/middleware/require-module";
import type { ValidatedContext } from "@/middleware/validate";
import { createDepositSyncsRepository, requestDepositSync } from "@/services/payments/deposit-sync";
import type { Env } from "@/types/env";
import {
  PAYMENT_TRANSACTION_KIND_ACTIONS,
  permittedPaymentTransactionKinds,
  permittedUnifiedTransactionModules,
  UNIFIED_TRANSACTION_MODULE_ACTIONS,
} from "./module-permissions";
import type {
  UnifiedTransactionsQuery,
  UnifiedTransactionsSummaryQuery,
  unifiedTransactionsQuerySchema,
  unifiedTransactionsSummaryQuerySchema,
} from "./schemas";

/** The filters both reads share, as each query schema parses them. */
interface LedgerFilters {
  scope?: import("@sdp/types/unified-transactions").ActivityScope;
  module?: UnifiedTransactionModule;
  kind?: string;
  status?: UnifiedTransactionStatus;
  custodyWalletId?: string;
}

/**
 * What the caller may read of the ledger, and how fresh its deposits are. Null when it may read
 * none of it. Refuses a `module` or Payments `kind` filter the caller cannot read.
 */
async function resolveLedgerAccess(c: Context<{ Bindings: Env }>, query: LedgerFilters) {
  const auth = getAuth(c);
  if (query.module !== undefined) {
    const sdpModule = UNIFIED_TRANSACTION_SDP_MODULES[query.module];
    if (!isModuleInChannel(c, sdpModule)) {
      throw moduleNotAvailable(sdpModule);
    }
  }
  const grantedModules = permittedUnifiedTransactionModules((action) =>
    callerMayPerform(c, action)
  );
  if (query.module !== undefined && !grantedModules.includes(query.module)) {
    const action = UNIFIED_TRANSACTION_MODULE_ACTIONS[query.module];
    throw missingAction(action);
  }
  // Each kind of Payments row also needs the read of the module it comes
  // from, and that module in the release channel.
  const paymentKinds = permittedPaymentTransactionKinds(
    (action) => callerMayPerform(c, action) && isActionInChannel(c, action)
  );
  if (query.module === "payments" && query.kind !== undefined) {
    assertPaymentKindPermitted(query.kind, paymentKinds);
  }
  // Rows of a module the caller's organization cannot use are not listed. A private preview the
  // organization is allowlisted for counts as in the channel, so its rows list as they would
  // once the module is stable (ADR 0005).
  const modules = grantedModules.filter(
    (module) =>
      isModuleInChannel(c, UNIFIED_TRANSACTION_SDP_MODULES[module]) &&
      (module !== "payments" || paymentKinds.length > 0)
  );
  if (modules.length === 0) return null;
  // Reading deposits asks for them to be fresh: the deposit sync records them (ADR 0015). Only
  // the project's own wallets are marked, only for a caller that may read deposits, and only
  // when the filters can list one: every recorded deposit is `succeeded`.
  const depositSync =
    query.scope !== "customers" &&
    auth.projectId !== null &&
    modules.includes("payments") &&
    paymentKinds.includes("deposit") &&
    (query.module === undefined || query.module === "payments") &&
    (query.kind === undefined || isSyncedKind(query.kind)) &&
    (query.status === undefined || query.status === "succeeded")
      ? await requestDepositSync(createDepositSyncsRepository(c.env), {
          organizationId: auth.organizationId,
          projectId: auth.projectId,
          custodyWalletId: query.custodyWalletId,
        })
      : undefined;
  return {
    modules,
    paymentKinds,
    // Ramp transfers are Payments rows, so an excluded provider is filtered by its stored provider.
    excludedRampProviders: RAMP_PROVIDERS.filter(
      (provider) => !isRampProviderInChannel(c, provider)
    ),
    organizationId: auth.organizationId,
    projectId: auth.projectId,
    depositSync,
  };
}

export async function listUnifiedTransactions(
  c: ValidatedContext<{ query: typeof unifiedTransactionsQuerySchema }>
) {
  const query: UnifiedTransactionsQuery = c.req.valid("query");
  const access = await resolveLedgerAccess(c, query);
  if (access === null) {
    return success(c, { transactions: [], nextCursor: null });
  }
  const { depositSync, ...scope } = access;
  const repository = createPostgresUnifiedTransactionsRepository(getDb(c.env));
  const result = await repository.list({
    ...query,
    ...scope,
    includeWalletIdentity: getAuth(c).authType === "clerk" && scope.projectId !== null,
  });
  // An undefined depositSync is left out of the JSON body.
  return success(c, { transactions: result.rows, nextCursor: result.nextCursor, depositSync });
}

/**
 * Totals per token over the same rows a list with these filters returns, summed in the database,
 * so a day's volume never pages through the ledger or reads chain.
 */
export async function summarizeUnifiedTransactions(
  c: ValidatedContext<{ query: typeof unifiedTransactionsSummaryQuerySchema }>
) {
  const query: UnifiedTransactionsSummaryQuery = c.req.valid("query");
  const access = await resolveLedgerAccess(c, query);
  if (access === null) {
    return success(c, { totals: [], transactionCount: 0, withoutAmountCount: 0 });
  }
  const { depositSync, ...scope } = access;
  // A send signed outside SDP and a move between the project's own wallets are listed, never
  // counted as volume, unless the `kind` filter asks for one (ADR 0015).
  const paymentKinds =
    query.kind === undefined
      ? scope.paymentKinds.filter((kind) => !isUncountedKind(kind))
      : scope.paymentKinds;
  const modules =
    paymentKinds.length > 0 ? scope.modules : scope.modules.filter((m) => m !== "payments");
  if (modules.length === 0) {
    return success(c, { totals: [], transactionCount: 0, withoutAmountCount: 0, depositSync });
  }
  const repository = createPostgresUnifiedTransactionsRepository(getDb(c.env));
  // The upper bound defaults to now, as documented, so a future-dated row never counts.
  const createdAtTo = query.createdAtTo ?? new Date().toISOString();
  const summary = await repository.summarize({
    ...query,
    ...scope,
    modules,
    paymentKinds,
    createdAtTo,
  });
  return success(c, {
    totals: summary.totals,
    transactionCount: summary.transactionCount,
    withoutAmountCount: summary.withoutAmountCount,
    depositSync,
  });
}

function isActionInChannel(c: Context<{ Bindings: Env }>, action: Action): boolean {
  return isActionInReleaseChannel(action, (module) => isModuleInChannel(c, module));
}

const paymentTransactionKindSchema = z.enum(PAYMENT_TRANSACTION_KINDS);

function isSyncedKind(kind: string): boolean {
  return PAYMENT_SYNCED_KINDS.some((synced) => synced === kind);
}

function isUncountedKind(kind: PaymentTransactionKind): boolean {
  return PAYMENT_UNCOUNTED_KINDS.some((uncounted) => uncounted === kind);
}

/** A Payments kind filter the caller cannot read is refused, naming the read it lacks. */
function assertPaymentKindPermitted(
  kind: string,
  paymentKinds: readonly PaymentTransactionKind[]
): void {
  // The query schema already checked the kind against the Payments kinds.
  const requested = paymentTransactionKindSchema.parse(kind);
  if (paymentKinds.includes(requested)) return;
  const action = PAYMENT_TRANSACTION_KIND_ACTIONS[requested];
  throw missingAction(action);
}

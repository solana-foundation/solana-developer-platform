import { MOVEMENTS } from "@sdp/types/movements";
import {
  cancelOperationSchema,
  compareEarnHistory,
  type OperationOption,
  preparedWithdrawalOption,
  refreshOperationSchema,
  submitOperationSchema,
} from "@sdp/types/operations";
import { assertNever } from "@sdp/types/payments";
import { Hono } from "hono";
import { getDb } from "@/db/client";
import {
  listLegacyCustomerMovements,
  operationOwnerWallets,
} from "@/db/repositories/earn-customer-routes.repository";
import type { OperationRecord, OperationScope } from "@/db/repositories/operations.repository";
import { getAuth } from "@/lib/auth";
import { badRequest, conflict, notFound } from "@/lib/errors";
import { invalidField, invalidFields } from "@/lib/field-errors";
import { decodeKeysetCursor, encodeKeysetCursor } from "@/lib/keyset-cursor";
import { assertCallerWalletInScope, assertMoneyStartAdmitted } from "@/lib/money-admission";
import { requireModuleForOrganization } from "@/lib/private-preview";
import { unifiedAuthMiddleware } from "@/middleware/auth";
import { type AuthorizeInput, authorize, getAuthorized } from "@/middleware/authorize";
import { idempotent, markIdempotencyCommitted } from "@/middleware/idempotency";
import { enforceMeteredQuota } from "@/middleware/metered-quota";
import { projectContextMiddleware } from "@/middleware/project-context";
import { assertCallerMayPerform, requireAction } from "@/middleware/require-action";
import { validateBody, validateParams, validateQuery } from "@/middleware/validate";
import { type AppContext, requireEarnStrategyForCaller } from "@/routes/earn/context";
import {
  type AuthorizedEarnPreparation,
  type AuthorizedEarnWithdrawal,
  authorizeEarnDeposit,
  authorizeStoredEarnWithdrawal,
  earnOperationActor,
  prepareEarnStrategyAction,
  prepareEarnWithdrawalCancel,
} from "@/routes/earn/core/prepare";
import { assertRecordedStrategyDepositAdmitted } from "@/routes/earn/handlers/admission";
import { EARN_QUOTAS } from "@/routes/earn/quotas";
import { listReadableEarnWallets } from "@/routes/earn/wallet-scope";
import { earnJurisdictionCredentialOf } from "@/services/earn/jurisdiction-gate";
import {
  isTerminalOperation,
  projectEarnOperation,
  projectEarnOperations,
  submitEarnOperation,
} from "@/services/earn/strategy-operations.service";
import { withdrawalNotCancellable } from "@/services/earn/vault-refusals";
import {
  assertReviewedOperationAction,
  createOperationsService,
} from "@/services/operations.service";
import type { Env } from "@/types/env";
import { approvalDeadlines } from "./approval-deadlines";
import { operationReplayBody, operationSuccess } from "./response";
import {
  dashboardOperationsListQuerySchema,
  operationIdParamsSchema as paramsSchema,
  operationsListQuerySchema as querySchema,
} from "./schemas";

interface AuthorizedOperation {
  record: OperationRecord;
  preparation: AuthorizedEarnPreparation | null;
}

interface AuthorizedCancel {
  record: OperationRecord;
  /** Set once a provider holds the withdrawal, which only a new transaction can take back. */
  held: { requestId: string; canCancel: boolean; withdrawal: AuthorizedEarnWithdrawal } | null;
}

/**
 * The route a refresh prepares: the advertised option the caller picked, else the route the
 * operation already holds. Picking is refused while nothing is advertised to pick from.
 */
function refreshedWithdrawalRoute(
  record: OperationRecord,
  optionId: string | undefined
): OperationOption | undefined {
  const { intent, nextAction, terms } = record.operation;
  if (nextAction?.type === "select_option" && optionId === undefined)
    throw invalidField(
      "optionId",
      "invalid_value",
      "Choose one of the advertised withdrawal options"
    );
  if (optionId === undefined)
    return intent.kind === "earn.withdraw"
      ? (preparedWithdrawalOption(record.operation) ?? undefined)
      : undefined;
  const option =
    intent.kind === "earn.withdraw"
      ? terms.options.find((candidate) => candidate.id === optionId)
      : undefined;
  if (option === undefined)
    throw invalidField(
      "optionId",
      "invalid_value",
      "Operation option is not advertised for selection"
    );
  return option;
}

/** The custody wallet that signs a stored operation, or null for an owner address. */
function custodyWalletIdOf(record: OperationRecord): string | null {
  return "walletId" in record.source ? record.source.walletId : null;
}

async function loadAuthorizedOperation(
  c: AppContext,
  scope: OperationScope,
  spend: boolean
): Promise<OperationRecord> {
  const cached = c.get("operationRecord");
  if (cached !== undefined) return cached;
  // The production exit check can reach this lookup before route validation.
  const params = paramsSchema.safeParse(c.req.param());
  if (!params.success) throw invalidFields(params.error);
  const { operationId } = params.data;
  const record = await createOperationsService(c.env).repository.get(scope, operationId);
  if (record === null) throw notFound("Operation");
  const auth = getAuth(c);
  const walletId = custodyWalletIdOf(record);
  if (walletId !== null) {
    const wallets = await listReadableEarnWallets(c, auth, scope.projectId);
    if (!wallets.some((wallet) => wallet.id === walletId)) throw notFound("Operation");
    if (spend) assertCallerWalletInScope(auth, walletId);
  }
  c.set("operationRecord", record);
  return record;
}

async function authorizeOperation(c: AppContext, spend: boolean): Promise<AuthorizedOperation> {
  const record = await loadAuthorizedOperation(c, earnOperationActor(c), spend);
  return { record, preparation: null };
}

async function authorizeRefresh(
  c: AppContext,
  input: AuthorizeInput
): Promise<AuthorizedOperation> {
  const authorized = await authorizeOperation(c, true);
  if (isTerminalOperation(authorized.record.operation)) return authorized;
  const { intent } = authorized.record.operation;
  switch (intent.kind) {
    case "earn.deposit": {
      const { kind: _, ...body } = intent;
      return { ...authorized, preparation: await authorizeEarnDeposit(c, { ...input, body }) };
    }
    case "earn.withdraw":
      return { ...authorized, preparation: await authorizeStoredEarnWithdrawal(c, intent) };
    default:
      return assertNever(intent);
  }
}

/**
 * Before a withdrawal reaches its provider, cancelling only stops SDP. Once the provider holds it,
 * cancelling moves the wallet's assets, so it needs what the withdrawal itself needed.
 */
async function authorizeCancel(c: AppContext, input: AuthorizeInput): Promise<AuthorizedCancel> {
  const { record } = await authorizeOperation(c, true);
  const { resourceRef } = record.operation;
  if (resourceRef?.kind !== "earn.withdrawal_request") return { record, held: null };
  assertCallerMayPerform(c, "earn.execute");
  const { canCancel, result } = await projectEarnOperation(c.env, record.scope, record.operation);
  if (result === null) throw notFound("Earn position");
  const withdrawal = await authorizeStoredEarnWithdrawal(c, {
    kind: "earn.withdraw",
    positionId: result.positionId,
    amount: { kind: "all" },
    ...cancelOperationSchema.parse(input.body),
  });
  return { record, held: { requestId: resourceRef.id, canCancel, withdrawal } };
}

/** New exposure is admitted after replay; withdrawals retain their exit boundary. */
async function admitOperationStart(c: AppContext, record: OperationRecord): Promise<void> {
  if (MOVEMENTS[record.operation.kind].kind !== "start") return;
  await assertMoneyStartAdmitted(
    c.env,
    record.scope,
    { surface: "http", movement: record.operation.kind, subjectId: record.operation.id },
    { custodyWalletId: custodyWalletIdOf(record) }
  );
}

const readOrCancelContext = projectContextMiddleware({ allowUnentitledProduction: () => true });
const movementContext = projectContextMiddleware({
  allowUnentitledProduction: async (c, scope) => {
    const record = await loadAuthorizedOperation(c, scope, true);
    return MOVEMENTS[record.operation.kind].kind === "exit";
  },
});

/** A shared URL retains each stored operation family's own money grants. */
export const operations = new Hono<{ Bindings: Env }>();
operations.use("*", unifiedAuthMiddleware());
// Operations are Earn's; nothing below runs for an organization Earn is not open to.
operations.use("*", requireModuleForOrganization("earn"));

operations.get(
  "/",
  readOrCancelContext,
  requireAction("earn.read"),
  validateQuery(
    (c) => (getAuth(c).authType === "clerk" ? dashboardOperationsListQuerySchema : querySchema),
    invalidFields
  ),
  async (c) => {
    const actor = earnOperationActor(c);
    const query = c.req.valid("query");
    const { operationIds, ...filters } = query;
    const wallets = await listReadableEarnWallets(c, actor.auth, actor.projectId);
    if (query.walletId !== undefined && !wallets.some((wallet) => wallet.id === query.walletId))
      throw notFound("Wallet");
    const walletHistory = "includeLegacy" in query && query.includeLegacy;
    const page = await createOperationsService(c.env).list(actor, {
      ...filters,
      // Exclude unsigned preparations before merging and paging wallet history.
      status: walletHistory ? "movement" : query.status,
      operationIds,
      allowedWalletIds: wallets.map((wallet) => wallet.id),
    });
    // Only the dashboard detail opts in. The public operations contract
    // stays strict and never receives synthetic operations.
    if (walletHistory && query.ownerAddress) {
      const limit = query.limit ?? 50;
      const cursor = query.cursor ? decodeKeysetCursor(query.cursor) : null;
      const legacy = await listLegacyCustomerMovements(
        getDb(c.env),
        actor,
        query.ownerAddress,
        limit + 1,
        cursor ? { createdAt: cursor.value, id: cursor.id } : null
      );
      const rows = [...page.operations, ...legacy].sort(compareEarnHistory);
      const visible = rows.slice(0, limit);
      const last = visible.at(-1);
      const result = {
        operations: await approvalDeadlines(
          c,
          actor,
          await projectEarnOperations(
            c.env,
            actor,
            visible.filter((row) => "intent" in row)
          )
        ),
        legacyMovements: visible.filter((row) => "direction" in row),
        nextCursor:
          last && (page.nextCursor || rows.length > limit)
            ? encodeKeysetCursor(last.createdAt, last.id)
            : null,
      };
      return operationSuccess(c, result);
    }
    const result = {
      ...page,
      operations: await approvalDeadlines(
        c,
        actor,
        await projectEarnOperations(c.env, actor, page.operations)
      ),
    };
    if ("scope" in query && (query.scope === "customers" || query.scope === "all")) {
      const ownerWallets = await operationOwnerWallets(
        getDb(c.env),
        actor,
        page.operations.map((op) => op.id)
      );
      return operationSuccess(c, { ...result, ownerWallets });
    }
    return operationSuccess(c, result);
  }
);

operations.get(
  "/:operationId",
  readOrCancelContext,
  requireAction("earn.read"),
  validateParams(paramsSchema, invalidFields),
  authorize((c) => authorizeOperation(c, false)),
  async (c) => {
    const { record } = getAuthorized<AuthorizedOperation>(c);
    const projected = await projectEarnOperation(c.env, record.scope, record.operation);
    const [operation] = await approvalDeadlines(c, record.scope, [projected]);
    return operationSuccess(c, { operation });
  }
);

operations.post(
  "/:operationId/submit",
  movementContext,
  requireAction("earn.execute"),
  validateParams(paramsSchema, invalidFields),
  validateBody(submitOperationSchema, invalidFields),
  authorize((c) => authorizeOperation(c, true)),
  idempotent({
    key: "required",
    serverErrors: "rerun",
    committedServerErrors: "store",
    replayBody: operationReplayBody,
  }),
  async (c) => {
    const { record } = getAuthorized<AuthorizedOperation>(c);
    const body = c.req.valid("json");
    await admitOperationStart(c, record);
    if (record.operation.intent.kind === "earn.deposit") {
      const { strategy } = await requireEarnStrategyForCaller(
        c,
        record.operation.intent.strategyId
      );
      await assertRecordedStrategyDepositAdmitted(
        c.env,
        record.scope,
        strategy,
        earnJurisdictionCredentialOf(getAuth(c))
      );
    }
    return operationSuccess(
      c,
      { operation: await submitEarnOperation(c.env, record.scope, record.operation.id, body, c) },
      202
    );
  }
);

operations.post(
  "/:operationId/refresh",
  movementContext,
  requireAction("earn.execute"),
  validateParams(paramsSchema, invalidFields),
  validateBody(refreshOperationSchema, invalidFields),
  authorize(authorizeRefresh),
  idempotent({
    key: "required",
    serverErrors: "rerun",
    committedServerErrors: "store",
    replayBody: operationReplayBody,
  }),
  async (c) => {
    const { record, preparation } = getAuthorized<AuthorizedOperation>(c);
    const body = c.req.valid("json");
    assertReviewedOperationAction(record, body);
    const service = createOperationsService(c.env);
    await service.repository.requireRefreshablePreparation(record.scope, record.operation.id, body);
    const route = refreshedWithdrawalRoute(record, body.optionId);
    if (preparation === null) throw badRequest("Operation has no refreshable action");
    await admitOperationStart(c, record);
    const attempt = await service.repository.getAttempt(record.scope, record.operation.id);
    if (
      "ownerAddress" in record.source &&
      record.operation.nextAction?.type === "sign_transaction" &&
      attempt?.signedTransaction == null
    ) {
      throw conflict("The exposed wallet transaction must be reconciled before refreshing", {
        reason: "wallet_transaction_outcome_unknown",
      });
    }
    const reference = attempt?.resourceRef;
    const proposalAttempt =
      reference?.kind === "custody.proposal" || reference?.kind === "custody.proposal_not_sent";
    if (
      attempt !== null &&
      (attempt.signedTransaction !== null || attempt.dispatchStartedAt !== null) &&
      !(proposalAttempt && record.operation.error !== null)
    ) {
      throw conflict("The current transaction must be reconciled before refreshing");
    }
    if (MOVEMENTS[record.operation.kind].kind === "start") {
      await enforceMeteredQuota(c, EARN_QUOTAS.deposit);
    }
    const prepared = await prepareEarnStrategyAction(c, preparation, route);
    const evidence = proposalAttempt
      ? { kind: "resolved_attempt" as const, resourceRef: reference }
      : { kind: "never_dispatched" as const };
    const operation = await service.repository.replacePreparedAction(
      record.scope,
      record.operation.id,
      record.operation,
      prepared,
      evidence
    );
    markIdempotencyCommitted(c);
    return operationSuccess(c, { operation }, 202);
  }
);

operations.post(
  "/:operationId/cancel",
  readOrCancelContext,
  requireAction("earn.manage"),
  validateParams(paramsSchema, invalidFields),
  validateBody(cancelOperationSchema, invalidFields),
  authorize(authorizeCancel),
  idempotent({
    key: "required",
    serverErrors: "rerun",
    committedServerErrors: "store",
    replayBody: operationReplayBody,
  }),
  async (c) => {
    const { record, held } = getAuthorized<AuthorizedCancel>(c);
    if (held !== null) {
      if (!held.canCancel) throw withdrawalNotCancellable();
      return prepareEarnWithdrawalCancel(c, held.withdrawal, held.requestId);
    }
    const service = createOperationsService(c.env);
    const operation = await service.cancelPreparation(record.scope, record.operation.id);
    markIdempotencyCommitted(c);
    return operationSuccess(c, { operation });
  }
);

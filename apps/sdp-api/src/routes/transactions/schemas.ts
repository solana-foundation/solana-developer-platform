import { timestampInputSchema, utcTimestampSchema } from "@sdp/types/timestamps";
import {
  ACTIVITY_SCOPES,
  activityWalletSchema,
  DEPOSIT_SYNC_STATUSES,
  UNIFIED_TRANSACTION_MODULE_CONTRACTS,
  UNIFIED_TRANSACTION_MODULES,
  UNIFIED_TRANSACTION_STATUSES,
  type UnifiedTransaction,
  type UnifiedTransactionModule,
  type UnifiedTransactionsListResponse,
  type UnifiedTransactionsSummaryResponse,
} from "@sdp/types/unified-transactions";
import { z } from "zod";

const commonFields = {
  id: z.string(),
  moduleId: z.string(),
  status: z.enum(UNIFIED_TRANSACTION_STATUSES),
  organizationId: z.string(),
  projectId: z.string().nullable(),
  custodyWalletId: z.string().nullable(),
  custodyWalletLabel: z.string().nullable(),
  token: z.string().nullable(),
  amount: z.string().nullable(),
  counterpartyId: z.string().nullable(),
  signature: z.string().nullable(),
  createdAt: utcTimestampSchema,
};

function transactionSchemaFor<
  Module extends UnifiedTransactionModule,
  const Kinds extends readonly string[],
  const Statuses extends readonly string[],
>(module: Module, kinds: Kinds, statuses: Statuses) {
  return z.object({
    ...commonFields,
    module: z.literal(module),
    kind: z.enum(kinds),
    moduleStatus: z.enum(statuses),
  });
}

const moduleSchemas = {
  payments: transactionSchemaFor(
    "payments",
    UNIFIED_TRANSACTION_MODULE_CONTRACTS.payments.kinds,
    UNIFIED_TRANSACTION_MODULE_CONTRACTS.payments.moduleStatuses
  ),
  earn: transactionSchemaFor(
    "earn",
    UNIFIED_TRANSACTION_MODULE_CONTRACTS.earn.kinds,
    UNIFIED_TRANSACTION_MODULE_CONTRACTS.earn.moduleStatuses
  ),
  dvp: transactionSchemaFor(
    "dvp",
    UNIFIED_TRANSACTION_MODULE_CONTRACTS.dvp.kinds,
    UNIFIED_TRANSACTION_MODULE_CONTRACTS.dvp.moduleStatuses
  ),
  issuance: transactionSchemaFor(
    "issuance",
    UNIFIED_TRANSACTION_MODULE_CONTRACTS.issuance.kinds,
    UNIFIED_TRANSACTION_MODULE_CONTRACTS.issuance.moduleStatuses
  ),
} satisfies Record<UnifiedTransactionModule, z.ZodTypeAny>;

export const unifiedTransactionSchema = z.discriminatedUnion("module", [
  moduleSchemas.payments,
  moduleSchemas.earn,
  moduleSchemas.dvp,
  moduleSchemas.issuance,
]) satisfies z.ZodType<UnifiedTransaction>;

export const depositSyncSchema = z
  .object({
    status: z
      .enum(DEPOSIT_SYNC_STATUSES)
      .describe(
        "`updating` while a listed wallet has not been read for deposits in the last two minutes, or is part way through a read; `current` otherwise. While it is `updating`, a deposit can still appear: read again later, a list from its first page."
      ),
    syncedAt: utcTimestampSchema
      .nullable()
      .describe(
        "When the least recently synced wallet was last synced, or null until every wallet has synced once."
      ),
  })
  .describe(
    "Freshness of the deposits in this response. Present when it can include deposits: a caller in a project with `transfers.read`, and no `module`, `kind` or `status` filter (any but `succeeded`) that leaves deposits out."
  );

export const unifiedTransactionsListResponseSchema = z.object({
  transactions: z.array(unifiedTransactionSchema),
  nextCursor: z.string().nullable(),
  depositSync: depositSyncSchema.optional(),
}) satisfies z.ZodType<UnifiedTransactionsListResponse>;

export const dashboardTransactionsListResponseSchema = unifiedTransactionsListResponseSchema.extend(
  {
    transactions: z.array(
      z.discriminatedUnion("module", [
        moduleSchemas.payments.extend({ activityWallet: activityWalletSchema.optional() }),
        moduleSchemas.earn.extend({ activityWallet: activityWalletSchema.optional() }),
        moduleSchemas.dvp.extend({ activityWallet: activityWalletSchema.optional() }),
        moduleSchemas.issuance.extend({ activityWallet: activityWalletSchema.optional() }),
      ])
    ),
  }
);

/** A Payments `kind` filter names one of the module's kinds, and only with `module`. */
function refineKind(
  query: { module?: UnifiedTransactionModule; kind?: string },
  context: z.RefinementCtx
): void {
  if (query.kind === undefined) return;
  if (query.module === undefined) {
    context.addIssue({ code: "custom", message: "kind requires module", path: ["kind"] });
    return;
  }
  const kinds: readonly string[] = UNIFIED_TRANSACTION_MODULE_CONTRACTS[query.module].kinds;
  if (!kinds.includes(query.kind)) {
    context.addIssue({ code: "custom", message: "kind is not valid for module", path: ["kind"] });
  }
}

const filterFields = {
  scope: z
    .enum(ACTIVITY_SCOPES)
    .describe(
      "Whose assets move. organization includes treasury transfers and custody movements. customers selects external owner movements. all (default) includes legacy rows with unknown ownership. Sponsorship does not change ownership."
    )
    .optional(),
  module: z.enum(UNIFIED_TRANSACTION_MODULES).optional(),
  kind: z
    .string()
    .optional()
    .describe(
      "Requires `module`. Payment types need the corresponding read action for transfers and deposits (`transfers.read`), batch items (`transfer_batches.read`), collections (`recurring.read`) or payment requests (`payment_requests.read`)."
    ),
  custodyWalletId: z
    .string()
    .max(128)
    .optional()
    .describe(
      "A custody wallet ID. Also matches a Payments row that names the wallet's address as its sender or recipient, such as a move into it from another of the project's wallets."
    ),
  counterpartyId: z.string().max(128).optional(),
  token: z
    .string()
    .max(128)
    .regex(/\S/, "token is blank")
    .optional()
    .describe("A token mint, or a well-known token's symbol. Not blank."),
};

export const unifiedTransactionsQuerySchema = z
  .object({
    scope: filterFields.scope,
    module: filterFields.module,
    kind: filterFields.kind,
    status: z.enum(UNIFIED_TRANSACTION_STATUSES).optional(),
    custodyWalletId: filterFields.custodyWalletId,
    counterpartyId: filterFields.counterpartyId,
    token: filterFields.token,
    search: z
      .string()
      .trim()
      .min(3)
      .max(200)
      .describe("Matches the start of a transaction ID, module ID or signature.")
      .optional(),
    createdAtFrom: timestampInputSchema
      .describe("Include transactions from this time onward. Use Z or a UTC offset.")
      .optional(),
    createdAtTo: timestampInputSchema
      .describe("Include transactions through this time. Use Z or a UTC offset.")
      .optional(),
    cursor: z.string().optional().describe("Pass `nextCursor` from the previous page."),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .superRefine(refineKind);

export type UnifiedTransactionsQuery = z.infer<typeof unifiedTransactionsQuerySchema>;

/** The longest range one summary covers. */
export const SUMMARY_MAX_RANGE_DAYS = 31;
const SUMMARY_MAX_RANGE_MS = SUMMARY_MAX_RANGE_DAYS * 24 * 60 * 60 * 1000;

export const unifiedTransactionsSummaryQuerySchema = z
  .object({
    scope: filterFields.scope,
    module: filterFields.module,
    kind: filterFields.kind,
    status: z
      .enum(UNIFIED_TRANSACTION_STATUSES)
      .default("succeeded")
      .describe("Which transactions to count. Defaults to `succeeded`: the ones that moved value."),
    custodyWalletId: filterFields.custodyWalletId,
    counterpartyId: filterFields.counterpartyId,
    token: filterFields.token,
    createdAtFrom: timestampInputSchema.describe(
      "Inclusive lower timestamp bound. Required: for today in the viewer's time zone, pass their local midnight."
    ),
    createdAtTo: timestampInputSchema
      .describe(
        `Inclusive upper timestamp bound. Defaults to now. The range spans at most ${SUMMARY_MAX_RANGE_DAYS} days.`
      )
      .optional(),
  })
  .superRefine((query, context) => {
    refineKind(query, context);
    const fromMs = Date.parse(query.createdAtFrom);
    const toMs = query.createdAtTo === undefined ? Date.now() : Date.parse(query.createdAtTo);
    if (toMs < fromMs) {
      // With no upper bound, the range ends now: a lower bound after it is the one at fault.
      context.addIssue({
        code: "custom",
        message:
          query.createdAtTo === undefined
            ? "createdAtFrom is in the future"
            : "createdAtTo is before createdAtFrom",
        path: [query.createdAtTo === undefined ? "createdAtFrom" : "createdAtTo"],
      });
    } else if (toMs - fromMs > SUMMARY_MAX_RANGE_MS) {
      context.addIssue({
        code: "custom",
        message: `The range spans more than ${SUMMARY_MAX_RANGE_DAYS} days`,
        path: ["createdAtFrom"],
      });
    }
  });

export type UnifiedTransactionsSummaryQuery = z.infer<typeof unifiedTransactionsSummaryQuerySchema>;

export const unifiedTransactionsSummaryResponseSchema = z.object({
  totals: z
    .array(
      z.object({
        token: z.string().describe("The token's mint address."),
        amount: z
          .string()
          .describe("What these transactions moved, summed exactly, as a decimal in token units."),
        transactionCount: z.number().int().nonnegative(),
      })
    )
    .describe(
      "Per token, the counted transactions with a disclosed amount. Amounts of different tokens never add: price each token to compare them."
    ),
  transactionCount: z
    .number()
    .int()
    .nonnegative()
    .describe("Every transaction counted, with or without a disclosed amount."),
  withoutAmountCount: z
    .number()
    .int()
    .nonnegative()
    .describe(
      "Counted transactions with no amount to add, such as a confidential payment. They are in `transactionCount` and in no total."
    ),
  depositSync: depositSyncSchema.optional(),
}) satisfies z.ZodType<UnifiedTransactionsSummaryResponse>;

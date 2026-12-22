import { z } from "zod";
import { CUSTODY_PROVIDERS } from "./custody";

/** Provider-owned execution never uses the input transaction blockhash as an approval deadline. */
export const CUSTODY_ASYNC_TRANSACTION_STATUSES = [
  "prepared",
  "claimed",
  "dispatching",
  "pending",
  "executing",
  "completed",
  "failed",
  "cancelled",
] as const;
export type CustodyAsyncTransactionStatus = (typeof CUSTODY_ASYNC_TRANSACTION_STATUSES)[number];

/** Only the worker that wins both versioned transitions may send a create. */
export const CUSTODY_ASYNC_DISPATCH_TARGET = {
  prepared: "claimed",
  claimed: "dispatching",
} as const satisfies Partial<Record<CustodyAsyncTransactionStatus, CustodyAsyncTransactionStatus>>;

const PROVIDER_OUTCOMES = ["pending", "executing", "completed", "failed", "cancelled"] as const;

export const CUSTODY_ASYNC_TRANSACTION_TRANSITIONS = {
  prepared: [CUSTODY_ASYNC_DISPATCH_TARGET.prepared, "failed"],
  claimed: [CUSTODY_ASYNC_DISPATCH_TARGET.claimed, "failed"],
  dispatching: PROVIDER_OUTCOMES,
  pending: PROVIDER_OUTCOMES,
  executing: ["executing", "completed", "failed", "cancelled"],
  completed: [],
  failed: [],
  cancelled: [],
} as const satisfies Record<
  CustodyAsyncTransactionStatus,
  readonly CustodyAsyncTransactionStatus[]
>;

/** After dispatch only a definitive create refusal or audited proof of nonexecution may close the request. */
export const CUSTODY_ASYNC_CREATE_REFUSABLE_STATUSES = [
  "prepared",
  "claimed",
  "dispatching",
] as const satisfies readonly CustodyAsyncTransactionStatus[];

/**
 * An execution the provider may still settle. The provider's own schedule, not an SDP broadcast,
 * decides when these end, so a deleted organization's Connection stays until none are left.
 */
export const CUSTODY_ASYNC_OPEN_STATUSES = [
  "prepared",
  "claimed",
  "dispatching",
  "pending",
  "executing",
] as const satisfies readonly CustodyAsyncTransactionStatus[];

/** A worker can stop a local claim or ask the provider to cancel a pending approval. */
export const CUSTODY_ASYNC_CANCELLABLE_STATUSES = [
  "prepared",
  "claimed",
  "pending",
] as const satisfies readonly CustodyAsyncTransactionStatus[];

export function isCancellableCustodyAsyncTransaction(
  status: CustodyAsyncTransactionStatus
): boolean {
  return CUSTODY_ASYNC_CANCELLABLE_STATUSES.some((value) => value === status);
}

export const CUSTODY_ASYNC_ENDED_STATUSES = [
  "failed",
  "cancelled",
] as const satisfies readonly CustodyAsyncTransactionStatus[];

export function isOpenCustodyAsyncTransaction(status: CustodyAsyncTransactionStatus): boolean {
  return CUSTODY_ASYNC_OPEN_STATUSES.some((value) => value === status);
}

export const CUSTODY_EXECUTION_LANES = ["sync", "async"] as const;

export const CUSTODY_ASYNC_CANCELLATION_STATUSES = [
  "not_requested",
  "requested",
  "acknowledged",
  "declined",
  "ambiguous",
] as const;
export type CustodyAsyncCancellationStatus = (typeof CUSTODY_ASYNC_CANCELLATION_STATUSES)[number];
export const CUSTODY_ASYNC_CANCELLATION_RETRYABLE_STATUSES = [
  "requested",
  "declined",
  "ambiguous",
] as const satisfies readonly CustodyAsyncCancellationStatus[];
export const CUSTODY_ASYNC_CANCELLATION_TRANSITIONS = {
  not_requested: ["requested"],
  requested: ["requested", "acknowledged", "declined", "ambiguous"],
  acknowledged: [],
  declined: ["requested"],
  ambiguous: ["requested"],
} as const satisfies Record<
  CustodyAsyncCancellationStatus,
  readonly CustodyAsyncCancellationStatus[]
>;

export const custodyFinalizedContextSchema = z.object({
  corroborated: z.literal(true).optional(),
  /** Persist only when settlement needs the finalized program events. */
  logs: z.array(z.string()).optional(),
  slot: z.string().regex(/^\d+$/),
  blockTime: z.string().regex(/^\d+$/).nullable(),
  /** What the wallet paid. Absent when another account paid, or verified before the fee was kept. */
  feeLamports: z.string().regex(/^\d+$/).optional(),
});
export type CustodyFinalizedContext = z.infer<typeof custodyFinalizedContextSchema>;

/** Successful verification is immutable and caches the exact finalized evidence. */
export const custodyAsyncVerificationSchema = z.discriminatedUnion("verification_status", [
  z.object({
    verification_status: z.literal("unverified"),
    verified_transaction: z.null(),
    executed_block_height: z.null(),
  }),
  z.object({
    verification_status: z.literal("verified"),
    verified_transaction: z.string(),
    executed_block_height: z.coerce.string().regex(/^\d+$/),
  }),
  z.object({
    verification_status: z.literal("refused"),
    verified_transaction: z.null(),
    executed_block_height: z.null(),
  }),
  z.object({
    verification_status: z.literal("failed"),
    verified_transaction: z.null(),
    executed_block_height: z.null(),
  }),
]);

export const custodyAsyncTransactionBindingSchema = z.object({
  provider: z.enum(CUSTODY_PROVIDERS),
  walletId: z.string().min(1),
  sourceAddress: z.string().min(1),
  account: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("managed") }),
    z.object({
      mode: z.literal("byok"),
      connectionId: z.string().min(1),
      accountFingerprint: z.string().min(1),
    }),
  ]),
});
export type CustodyAsyncTransactionBinding = z.infer<typeof custodyAsyncTransactionBindingSchema>;

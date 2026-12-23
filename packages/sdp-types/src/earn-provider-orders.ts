import { z } from "zod";

/** Exact success state in WisdomTree Connect's published order lifecycle. */
export const WISDOMTREE_ORDER_SETTLED_STATUS = "Settled";
/** Provider refusal/refund needs recovery evidence, never an inferred payout. */
export const WISDOMTREE_ORDER_RECOVERY_STATUSES = [
  "Failed",
  "Order Failed",
  "Order Refunded",
  "Cancelled",
] as const;

/** Known pending states; unfamiliar states remain pending and emit diagnostics. */
export const WISDOMTREE_ORDER_IN_FLIGHT_STATUSES = [
  "Order Received",
  "Order Approved",
  "Order Valid",
  "FA Approval",
  "Settling - Token Delivered",
  "Settling - Tokens Burned",
  "Settling - Conversion Token Received",
] as const;

/** Complete known lifecycle vocabulary, derived from its canonical status sets. */
export const WISDOMTREE_ORDER_STATUSES = [
  ...WISDOMTREE_ORDER_IN_FLIGHT_STATUSES,
  WISDOMTREE_ORDER_SETTLED_STATUS,
  ...WISDOMTREE_ORDER_RECOVERY_STATUSES,
] as const;

/** A definitive correlation failure holds settlement for investigation, never a new send. */
export const EARN_PROVIDER_SETTLEMENT_MISMATCH_REASONS = [
  "amount_mismatch",
  "identity_mismatch",
] as const;
export type EarnProviderSettlementMismatchReason =
  (typeof EARN_PROVIDER_SETTLEMENT_MISMATCH_REASONS)[number];

/** Durable settlement hold; it does not claim delivery, failure or nonexecution. */
export const earnProviderSettlementHoldSchema = z.strictObject({
  reason: z.enum(EARN_PROVIDER_SETTLEMENT_MISMATCH_REASONS),
  message: z.string().min(1).max(2000),
  observedAt: z.iso.datetime(),
});
export type EarnProviderSettlementHold = z.infer<typeof earnProviderSettlementHoldSchema>;

/** How long a delivery without a recorded deadline may take before it is overdue. */
export const EARN_DELIVERY_INVESTIGATION_SECONDS = 24 * 60 * 60;

/**
 * How an open order stands with its provider.
 * - `expected`: SDP counts on a delivery, which is overdue after a day.
 * - `unreported`: the provider's latest answer is a 404, more than a day after the
 *   source transaction finalized. That claims neither delivery nor failure.
 */
export const EARN_PROVIDER_REPORT_STATUSES = ["expected", "unreported"] as const;
export type EarnProviderReportStatus = (typeof EARN_PROVIDER_REPORT_STATUSES)[number];

/** Where every order starts, before SDP records a change. */
export const EARN_INITIAL_PROVIDER_REPORT_STATUS = "expected" satisfies EarnProviderReportStatus;

/** Allowed sources by target. */
export const EARN_PROVIDER_REPORT_TRANSITIONS = {
  expected: ["unreported"],
  unreported: ["expected"],
} as const satisfies Record<EarnProviderReportStatus, readonly EarnProviderReportStatus[]>;

/** Written to the movement's `provider_data.providerReport` on each change. */
export const earnProviderReportSchema = z.strictObject({
  status: z.enum(EARN_PROVIDER_REPORT_STATUSES),
  changedAt: z.iso.datetime(),
});
export type EarnProviderReport = z.infer<typeof earnProviderReportSchema>;

/** Provider-read diagnostics carry no credentials or raw response payload. */
export const earnProviderSettlementObservationSchema = z.discriminatedUnion("reason", [
  z.strictObject({ reason: z.literal("not_visible"), httpStatus: z.literal([403, 404]) }),
  z.strictObject({ reason: z.literal("unknown_status"), status: z.string().min(1) }),
  z.strictObject({
    reason: z.literal("conflicting_report"),
    field: z.enum(["identity", "destination", "amount"]),
  }),
]);
export type EarnProviderSettlementObservation = z.infer<
  typeof earnProviderSettlementObservationSchema
>;

/** Read a durable hold from the movement's open provider metadata. */
export function providerSettlementHoldFromData(
  data: Record<string, unknown>
): EarnProviderSettlementHold | null {
  if (!Object.hasOwn(data, "providerSettlementHold")) return null;
  return earnProviderSettlementHoldSchema.parse(data.providerSettlementHold);
}

/** Read an open order's report status from the movement's open provider metadata. */
export function providerReportStatusFromData(
  data: Record<string, unknown>
): EarnProviderReportStatus {
  if (!Object.hasOwn(data, "providerReport")) return EARN_INITIAL_PROVIDER_REPORT_STATUS;
  return earnProviderReportSchema.parse(data.providerReport).status;
}

export const EARN_PROVIDER_REDEMPTION_MODES = ["standard", "instant"] as const;
export type EarnProviderRedemptionMode = (typeof EARN_PROVIDER_REDEMPTION_MODES)[number];
/** Recorded only after a provider-correlated destination transaction is verified at finality. */
export const earnProviderSettlementSchema = z.object({
  outcome: z.enum(["delivered", "cancelled"]),
  sourceSignature: z.string().min(1),
  destinationSignature: z.string().min(1),
  ownerAddress: z.string().min(1),
  providerReference: z.string().min(1),
  tokenMint: z.string().min(1),
  amount: z.string().regex(/^\d+(?:\.\d+)?$/),
  observedSlot: z.string().regex(/^\d+$/),
});
export type EarnProviderSettlement = z.infer<typeof earnProviderSettlementSchema>;

export function providerSettlementFromData(
  data: Record<string, unknown>
): EarnProviderSettlement | null {
  const result = earnProviderSettlementSchema.safeParse(data.providerSettlement);
  return result.success ? result.data : null;
}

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

/**
 * The provider had not reported this order a day after its source transaction finalized.
 * It claims neither delivery nor failure, and clears once the provider reports the order.
 */
export const earnProviderOrderUnreportedSchema = z.strictObject({ observedAt: z.iso.datetime() });
export type EarnProviderOrderUnreported = z.infer<typeof earnProviderOrderUnreportedSchema>;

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

/** Read the unreported mark from the movement's open provider metadata. */
export function providerOrderUnreportedFromData(
  data: Record<string, unknown>
): EarnProviderOrderUnreported | null {
  if (!Object.hasOwn(data, "providerOrderUnreported")) return null;
  return earnProviderOrderUnreportedSchema.parse(data.providerOrderUnreported);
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

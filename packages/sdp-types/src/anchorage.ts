import { z } from "zod";

/** Anchorage's withdrawal questionnaire. No beneficiary PII is collected by SDP. */
export const ANCHORAGE_WITHDRAWAL_PURPOSES = [
  "TRADING_SETTLEMENT",
  "LENDING",
  "INVESTMENT",
  "EXPENSES",
  "FEE_PAYMENT",
  "GRANT_PAYMENT",
  "PRIZE_AWARD",
  "GIFT",
  "REIMBURSEMENT",
  "REBALANCE",
  "INTRA_COMPANY",
  "REWARDS_DISTRIBUTION",
] as const;

/** Beta supports an organization's own funds, to a pre-approved trusted destination. */
export const anchorageWithdrawalOptionsSchema = z.strictObject({
  purpose: z.enum(ANCHORAGE_WITHDRAWAL_PURPOSES),
});
export type AnchorageWithdrawalOptions = z.infer<typeof anchorageWithdrawalOptionsSchema>;

export const anchorageWithdrawalIntentSchema = anchorageWithdrawalOptionsSchema.extend({
  amount: z.string().regex(/^\d+(?:\.\d+)?$/),
  destinationAddress: z.string().min(32).max(44),
  trustedDestinationId: z.string().min(1).max(256),
});
export type AnchorageWithdrawalIntent = z.infer<typeof anchorageWithdrawalIntentSchema>;

import { z } from "zod";

/**
 * A provider's live verdict on one wallet's deposit admission — the shared
 * shape of the `EarnDepositEligibilityProvider` capability's answer and of the
 * wire read the dashboard polls. One definition, so the two cannot drift.
 */
export interface EarnDepositEligibility {
  eligible: boolean;
  /** The provider's stated reason when ineligible — customer-renderable prose. */
  reason?: string;
  /** Only the dashboard's scoped custody-wallet read may expose a restriction. */
  restriction?: "fund_frozen";
}

/** Approval is advisory at read time; money-in always checks again. */
export const earnDepositEligibilitySchema: z.ZodType<EarnDepositEligibility> = z
  .object({
    eligible: z.boolean(),
    reason: z.string().optional(),
    restriction: z.literal("fund_frozen").optional(),
  })
  .refine((verdict) => !verdict.eligible || verdict.restriction === undefined);

/** Public preparation refusals deliberately do not identify the underlying restriction. */
export const EARN_DEPOSIT_INELIGIBLE = "deposit_ineligible";
export const EARN_DEPOSIT_INELIGIBLE_MESSAGE =
  "This wallet is currently ineligible to receive shares of this fund.";

/**
 * The dashboard's deposit-eligibility preflight states. The hook derives one
 * status, and the dashboard uses the predicates below to offer actions.
 *
 * - `not_required` — the strategy has no eligibility gate.
 * - `select_wallet` — a gate exists and no wallet is selected yet.
 * - `checking` — a wallet is selected and the live read has not answered yet.
 * - `approved` — the live read approved the selected wallet.
 * - `not_approved` — the live read refused the selected wallet.
 * - `fund_frozen` — this wallet cannot receive shares of the selected fund.
 * - `unavailable` — the read failed; the wallet may still be approved, and
 *   Review stays closed until a recheck answers.
 */
export const EARN_DEPOSIT_ELIGIBILITY_STATUSES = [
  "not_required",
  "select_wallet",
  "checking",
  "approved",
  "not_approved",
  "fund_frozen",
  "unavailable",
] as const;

export type EarnDepositEligibilityStatus = (typeof EARN_DEPOSIT_ELIGIBILITY_STATUSES)[number];

/**
 * Whether the dashboard's Review button is allowed at this preflight state:
 * the gate is absent, or the selected wallet's live read approved it.
 */
export function isEarnDepositReviewAllowed(status: EarnDepositEligibilityStatus): boolean {
  return status === "not_required" || status === "approved";
}

/** Whether the user can start or continue onboarding with the issuer. */
export function isEarnDepositOnboardingOffered(status: EarnDepositEligibilityStatus): boolean {
  return status === "select_wallet" || status === "not_approved";
}

/** Whether the user can retry a completed check for the selected wallet. */
export function isEarnDepositEligibilityRetryAllowed(
  status: EarnDepositEligibilityStatus
): boolean {
  return status === "not_approved" || status === "fund_frozen" || status === "unavailable";
}

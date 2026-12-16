import { z } from "zod";
import { earnSwapSourceTokens } from "./earn";
import { earnProviderDepositSettlement } from "./provider-access";
import type { SolanaCluster } from "./well-known-tokens";

/** Recheck the selected wallet when its cached route availability expires. */
export const EARN_DEPOSIT_ELIGIBILITY_REFRESH_MS = 30_000;

/** Candidate sources in picker order. A specific pair still needs a live route. */
export function earnDepositSwapMints(
  cluster: SolanaCluster,
  provider: string,
  depositMint: string
): string[] {
  if (earnProviderDepositSettlement(provider) !== "atomic") return [];
  return earnSwapSourceTokens(cluster)
    .map(({ mint }) => mint)
    .filter((mint) => mint !== depositMint);
}

/** Wire reasons for a funding route that cannot be used for this deposit. */
export const EARN_DEPOSIT_SWAP_REFUSAL = {
  noRoute: "swap_route_unavailable",
  noAtomicRoute: "atomic_swap_route_unavailable",
  tooLarge: "atomic_swap_deposit_too_large",
} as const satisfies Record<string, string>;

const swapRefusals: ReadonlySet<string> = new Set(Object.values(EARN_DEPOSIT_SWAP_REFUSAL));

/** A refused route can be dropped from Pay with. An outage is inconclusive. */
export function isEarnDepositSwapRefusal(reason: unknown): boolean {
  return typeof reason === "string" && swapRefusals.has(reason);
}

/** Approval is advisory at read time; money-in always checks again. */
export const earnDepositEligibilitySchema = z
  .object({
    eligible: z.boolean(),
    /** The provider's customer-facing reason when ineligible. */
    reason: z.string().optional(),
    /** Only the dashboard's scoped custody-wallet read may expose a restriction. */
    restriction: z.literal("fund_frozen").optional(),
    swapMints: z
      .array(z.string())
      .optional()
      .describe(
        "Dashboard only. Lists requested funding mints whose compact 100-unit mainnet deposit fits with the applicable payer, venues and custody byte allowance. SDP caches availability for 30 seconds per vault, mint, sponsorship mode and byte allowance. An unreadable table omits only routes that depend on it. Preparation simulates the actual amount."
      ),
    unverifiedSwapMints: z
      .array(z.string())
      .optional()
      .describe(
        "Dashboard only. Lists requested funding mints with inconclusive route checks. A route refusal leaves its mint out of both lists."
      ),
  })
  .refine((verdict) => !verdict.eligible || verdict.restriction === undefined);

/** Providers supply the verdict. The API alone attaches dashboard routes. */
export type EarnDepositEligibility = Omit<
  z.infer<typeof earnDepositEligibilitySchema>,
  "swapMints" | "unverifiedSwapMints"
>;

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

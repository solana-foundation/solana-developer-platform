import { divideDecimalAmounts } from "@sdp/payments/decimal";
import { earnWithdrawalRouteOf } from "@sdp/types/earn-withdrawal-routes";
import { type Operation, preparedWithdrawalOption } from "@sdp/types/operations";
import { movementRecoveryRoute } from "./earn-movement-status";

/**
 * A review's rules, apart from the review that draws them (`earn-operation-review.tsx`): which
 * description its terms show, and what its buttons do while the terms renew.
 */

/** Where a review's terms stand: current, renewing, or stale once a renewal fails. */
export type EarnReviewRenewal =
  | { type: "current" }
  | { type: "renewing"; actionId: string }
  | { type: "stale"; actionId: string };

/** A malformed quote or zero input must never turn into a displayed price. */
export function quotedSwapRate(input: string, quotedOutput: string): string | undefined {
  try {
    return divideDecimalAmounts(quotedOutput, input);
  } catch {
    return undefined;
  }
}

/**
 * The terms' description, unless it only repeats the prepared route's name: the Route row names
 * the route and a queue's terms, so the description shows only when it says more, such as an
 * older queue's label. A cancellation's status says what comes back instead (`earnStatusNote`).
 */
export function reviewDescription(operation: Operation): string | undefined {
  if (movementRecoveryRoute(operation) !== undefined) return undefined;
  const prepared = operation.kind === "earn.withdraw" ? preparedWithdrawalOption(operation) : null;
  const routeName =
    prepared === null ? undefined : (earnWithdrawalRouteOf(prepared)?.label ?? prepared.label);
  return operation.terms.description === routeName ? undefined : operation.terms.description;
}

/**
 * What a review waits on: nothing, so it takes a press; a renewal nobody asked for, which holds only
 * what acts on the operation; or the answer to a press, which holds everything.
 */
export type EarnReviewWait = "none" | "renewal" | "press";

/**
 * What a review's buttons do at each renewal stage: submit while the terms are current, wait
 * while a request runs, and offer a retry once a renewal fails.
 *
 * @param stage - Where the terms stand.
 * @param wait - What the review waits on.
 * @param expired - The terms under review have lapsed.
 * @returns Whether to offer a retry, and what the submit button waits on.
 */
export function reviewButtonState(
  stage: EarnReviewRenewal["type"],
  wait: EarnReviewWait,
  expired: boolean
): { offerRetry: boolean; submitWait: EarnReviewWait } {
  switch (stage) {
    case "current":
      return { offerRetry: false, submitWait: expired && wait === "none" ? "renewal" : wait };
    case "renewing":
      return { offerRetry: false, submitWait: wait };
    case "stale":
      return { offerRetry: true, submitWait: "renewal" };
    default: {
      const unhandled: never = stage;
      throw new Error(`Unknown Earn review renewal stage: ${unhandled}`);
    }
  }
}

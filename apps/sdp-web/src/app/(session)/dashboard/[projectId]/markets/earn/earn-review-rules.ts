import { divideDecimalAmounts } from "@sdp/payments/decimal";
import { earnWithdrawalRouteOf } from "@sdp/types/earn-withdrawal-routes";
import { type Operation, preparedWithdrawalOption } from "@sdp/types/operations";

/**
 * A review's rules, apart from the review that draws them (`earn-operation-review.tsx`): which
 * description its terms show, and what its buttons do while the terms renew.
 */

/** Where a review's terms stand: current, renewing, or stale once a renewal fails. */
export type EarnReviewRenewal =
  | { type: "current" }
  | { type: "renewing"; actionId: string }
  | { type: "stale"; actionId: string };

/** The prepared step names what leaves the wallet. Older deposits have only the intent. */
export function reviewDepositInput(operation: Operation | undefined) {
  return operation?.intent.kind === "earn.deposit"
    ? (operation.terms.inputAmount ?? operation.intent.amount)
    : undefined;
}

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
 * the route and a queue's terms, so the description shows only when it says more, such as a
 * release's consent or an older queue's label.
 */
export function reviewDescription(operation: Operation): string | undefined {
  const prepared = operation.kind === "earn.withdraw" ? preparedWithdrawalOption(operation) : null;
  const routeName =
    prepared === null ? undefined : (earnWithdrawalRouteOf(prepared)?.label ?? prepared.label);
  return operation.terms.description === routeName ? undefined : operation.terms.description;
}

/**
 * What a review's buttons do at each renewal stage: submit while the terms are current, nothing
 * while they renew, and a retry once a renewal fails.
 *
 * @param stage - Where the terms stand.
 * @param busy - An action on the operation is running.
 * @param expired - The terms under review have lapsed.
 * @returns Whether to offer a retry, and the submit button's state.
 */
export function reviewButtonState(
  stage: EarnReviewRenewal["type"],
  busy: boolean,
  expired: boolean
) {
  switch (stage) {
    case "current":
      return { offerRetry: false, submitDisabled: busy || expired, submitLoading: busy };
    case "renewing":
      return { offerRetry: false, submitDisabled: true, submitLoading: false };
    case "stale":
      return { offerRetry: !busy, submitDisabled: true, submitLoading: false };
    default: {
      const unhandled: never = stage;
      throw new Error(`Unknown Earn review renewal stage: ${unhandled}`);
    }
  }
}

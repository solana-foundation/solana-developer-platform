/**
 * The millisecond math behind the recurring payment collection schedule
 * (`recurring-payment-lifecycle.ts`), isolated as pure functions over epoch
 * milliseconds so the timing guarantees are formally verifiable (LemmaScript,
 * Dafny backend): `lsc check --backend=dafny
 * packages/sdp-payments/src/recurring-schedule-math.ts` from the repo root.
 *
 * The invariant these functions carry, and the schedule that uses them keeps:
 *
 * 1. **A collection is never scheduled before the minimum** — one full period
 *    after the period start. A request that lands earlier is refused as
 *    `too_early` or, when the caller allows it, clamped forward to the
 *    minimum. So money never leaves a customer's account for a period that
 *    has not elapsed.
 * 2. **The next cadence boundary is the first one strictly after `now`** —
 *    past-due schedules skip whole periods without catching up, yet never
 *    skip a boundary that could still be paid: the result is at least one
 *    full period after the anchor, strictly after `now`, and its predecessor
 *    (one period earlier) has already elapsed unless it is the very first
 *    boundary.
 *
 * Inputs are epoch milliseconds (`Date#getTime` values); parsing and
 * formatting stay in the caller. Callers pass back exactly the string the
 * request named or the minimum as produced by `nextRecurringPaymentCollectionDueAt`,
 * so the string forms are unchanged by this module.
 */

/** How a requested collection stands against the schedule's minimum. */
export type CollectionScheduleDecision = "scheduled_requested" | "scheduled_minimum" | "too_early";

/**
 * How a requested collection time stands against the schedule's minimum: taken
 * as asked (`scheduled_requested`) when it is not before the minimum, clamped
 * forward to the minimum (`scheduled_minimum`) when it is early and the caller
 * allows clamping, and refused (`too_early`) when it is early and clamping is
 * not allowed. The minimum itself is never refused and never clamped.
 */
export function resolveRequestedCollectionScheduleMs(
  requestedDueAtMs: number,
  clampToMinimum: boolean,
  minimumDueAtMs: number
): CollectionScheduleDecision {
  //@ verify
  //@ ensures \result === "too_early" ==> requestedDueAtMs < minimumDueAtMs
  //@ ensures \result === "scheduled_minimum" ==> requestedDueAtMs < minimumDueAtMs
  //@ ensures \result === "scheduled_requested" ==> requestedDueAtMs >= minimumDueAtMs
  if (requestedDueAtMs < minimumDueAtMs) {
    return clampToMinimum ? "scheduled_minimum" : "too_early";
  }
  return "scheduled_requested";
}

/**
 * The first collection boundary strictly after `nowMs`, in whole periods from
 * `dueMs`: `dueMs + k * periodMs` for the smallest `k >= 1` whose boundary is
 * after `nowMs`. A skipped period is never caught up — the result is always at
 * least one full period after `dueMs`, even when `nowMs` is already past
 * several — and no payable boundary is skipped: unless the result is the very
 * first boundary, one period before it has already elapsed.
 */
export function firstCollectionBoundaryAfterMs(
  dueMs: number,
  periodMs: number,
  nowMs: number
): number {
  //@ verify
  //@ requires periodMs > 0
  //@ ensures \result > nowMs
  //@ ensures \result >= dueMs + periodMs
  //@ ensures (\result - dueMs) % periodMs === 0
  //@ ensures \result - periodMs <= nowMs || \result === dueMs + periodMs
  const periods = Math.max(1, Math.floor((nowMs - dueMs) / periodMs) + 1);
  return dueMs + periods * periodMs;
}

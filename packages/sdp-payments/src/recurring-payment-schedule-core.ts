/**
 * Pure numeric core of the recurring-payment collection schedule, isolated for
 * formal verification: everything here runs on epoch-milliseconds integers
 * after the callers parsed their ISO strings, so the money-safety invariants
 * below can be proven with LemmaScript (`lsc check --backend=dafny` on this
 * file) instead of only being exemplified by unit tests.
 *
 * The invariant that matters (SCHEDULE-MIN): a recurring payment is never
 * scheduled to collect before its minimum eligible boundary. `decideCollectionSchedule`
 * never returns a decision whose due time precedes `minimumMs`, and
 * `firstDueBoundaryAfterMs` always returns a boundary strictly after `now`
 * that lands exactly on the schedule's period grid — one or more whole
 * periods after `dueMs`, so an elapsed period is never caught up and a
 * collection never fires at or before the moment it is computed.
 */

/** Outcome of deciding a schedule request against the minimum eligible boundary. */
export type CollectionScheduleDecision = "scheduled_requested" | "scheduled_minimum" | "too_early";

/**
 * The first collection boundary strictly after `now`, in whole periods from
 * `dueMs`. A skipped period is never caught up: the subscriptions program
 * forfeits an elapsed period's allowance too.
 */
export function firstDueBoundaryAfterMs(dueMs: number, periodMs: number, nowMs: number): number {
  //@ verify
  //@ requires periodMs > 0
  //@ ensures \result > nowMs
  //@ ensures exists(k: int, k >= 1 && \result === dueMs + k * periodMs)
  const periods = Math.max(1, Math.floor((nowMs - dueMs) / periodMs) + 1);
  return dueMs + periods * periodMs;
}

/**
 * Decides a collection schedule request against `minimumMs`, the earliest
 * boundary the period allows. `scheduled_minimum` means the request wanted an
 * earlier collection and is clamped to the minimum; `too_early` means it is
 * refused instead; `scheduled_requested` keeps the requested time, which is
 * never before the minimum.
 */
export function decideCollectionSchedule(
  requestedMs: number,
  minimumMs: number,
  clampToMinimum: boolean
): CollectionScheduleDecision {
  //@ verify
  //@ ensures \result === "scheduled_requested" ==> requestedMs >= minimumMs
  //@ ensures \result === "too_early" ==> requestedMs < minimumMs
  if (requestedMs < minimumMs) {
    return clampToMinimum ? "scheduled_minimum" : "too_early";
  }
  return "scheduled_requested";
}

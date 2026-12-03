/**
 * The collection-timing core of the recurring payment lifecycle, isolated as a
 * pure module over epoch milliseconds and formally verified with LemmaScript
 * (Dafny backend). Nothing here imports anything: every function is total over
 * its contract, and the wrappers in `./recurring-payment-lifecycle` are the
 * only production callers.
 *
 * Two invariants that must always hold are proved, for every input satisfying
 * the contracts — the example-based tests in
 * `recurring-payment-lifecycle.test.ts` sample them, they do not establish
 * them:
 *
 * 1. **The minimum is one full period.** `minimumCollectionDueAtMs` is exactly
 *    the period start plus one period — the single definition of "earliest
 *    eligible collection" the other proofs are stated against.
 * 2. **No early collection.** A recurring payment's next collection is never
 *    before one full period after its period start:
 *    - `firstCollectionDueAfterMs` lands strictly after `now`, exactly on the
 *      schedule's own period grid counted from the anchor (`result - dueMs`
 *      is a whole multiple of the period, at least one period — a skipped
 *      period is forfeited, never caught up: the product decision this
 *      function exists to enforce),
 *    - `resolveCollectionScheduleMs` admits a requested collection time only
 *      at or after the minimum, so a caller cannot pull a collection earlier
 *      than one full period after the period start.
 *
 *    Either failure would charge a customer twice inside one period, or at an
 *    arbitrary time off the schedule's own grid.
 *
 * Re-run the proofs with `lsc check --backend=dafny
 * src/recurring-collection-timing.ts` (Dafny 4.x on PATH); the proof artifacts
 * `recurring-collection-timing.dfy` (proof additions) and
 * `recurring-collection-timing.dfy.gen` (generated, regenerable) sit beside
 * this file, and the repo-root `LemmaScript-files.txt` lists it for batch
 * runs.
 *
 * Contract coverage: the proofs are stated over mathematical integers within
 * the epoch-millisecond domain the callers produce — positive integral
 * periods and non-negative times. The wrappers pass exactly such values (the
 * only values `Date.getTime` produces for a real 1970+ timestamp) and route
 * anything else to the pre-verification arithmetic, so behavior outside the
 * contracts is unchanged.
 */

/**
 * The earliest collection a period allows: exactly one full period after the
 * period start.
 */
export function minimumCollectionDueAtMs(periodStartAtMs: number, periodMs: number): number {
  //@ verify
  //@ requires periodMs > 0
  //@ ensures \result == periodStartAtMs + periodMs
  return periodStartAtMs + periodMs;
}

/**
 * The first collection boundary strictly after `nowMs`, in whole periods from
 * `dueMs`. A skipped period is never caught up: the recurring payments program
 * forfeits an elapsed period's allowance too.
 *
 * The contract is stated over the epoch-millisecond domain the callers
 * produce: a positive integral period, and non-negative times (any schedule
 * anchor, and any collector clock, is after 1970-01-01). The wrappers route
 * anything else to the pre-verification arithmetic.
 */
export function firstCollectionDueAfterMs(dueMs: number, periodMs: number, nowMs: number): number {
  //@ verify
  //@ requires periodMs > 0
  //@ requires dueMs >= 0
  //@ requires nowMs >= 0
  //@ ensures \result > nowMs
  //@ ensures exists (k: int, \result == dueMs + k * periodMs && k >= 1)
  const periods = Math.max(1, Math.floor((nowMs - dueMs) / periodMs) + 1);
  return dueMs + periods * periodMs;
}

/** A collection schedule request, over epoch milliseconds. */
export interface CollectionScheduleRequest {
  /**
   * The caller's requested collection time, or null when the request asks for
   * the next period slot rather than a specific time.
   */
  requestedDueAtMs: number | null;
  /** Pull a requested time before the minimum up to the minimum instead of refusing it. */
  clampToMinimum: boolean;
}

/** A collection schedule resolution, over epoch milliseconds. */
export interface CollectionSchedule {
  /**
   * Whether the collection may proceed at all. False means the request asked
   * for a time before the minimum and was not clamped: nothing is collected.
   */
  admitted: boolean;
  /** The collection time: the requested time when admitted unclamped, otherwise the minimum. */
  nextCollectionDueAtMs: number;
  /** The earliest eligible collection: one full period after the period start. */
  minimumDueAtMs: number;
  /** A requested time before the minimum was pulled up to the minimum. */
  clamped: boolean;
}

/**
 * Decides a collection schedule against the minimum: a requested time at or
 * after the minimum stands; one before it is refused (`too early`) or pulled
 * up to the minimum (`clamped`); a request for the next period slot takes the
 * minimum. The minimum itself is never shifted — whatever happens, the
 * resolution never collects before it.
 */
export function resolveCollectionScheduleMs(
  request: CollectionScheduleRequest,
  minimumDueAtMs: number
): CollectionSchedule {
  //@ verify
  //@ ensures \result.minimumDueAtMs == minimumDueAtMs
  //@ ensures \result.admitted ==> \result.nextCollectionDueAtMs >= \result.minimumDueAtMs
  //@ ensures \result.admitted && \result.clamped ==> \result.nextCollectionDueAtMs == \result.minimumDueAtMs
  //@ ensures !\result.admitted ==> !\result.clamped
  const requested = request.requestedDueAtMs === null ? minimumDueAtMs : request.requestedDueAtMs;
  if (requested < minimumDueAtMs) {
    if (request.requestedDueAtMs !== null && request.clampToMinimum) {
      return {
        admitted: true,
        nextCollectionDueAtMs: minimumDueAtMs,
        minimumDueAtMs: minimumDueAtMs,
        clamped: true,
      };
    }
    return {
      admitted: false,
      nextCollectionDueAtMs: minimumDueAtMs,
      minimumDueAtMs: minimumDueAtMs,
      clamped: false,
    };
  }
  return {
    admitted: true,
    nextCollectionDueAtMs: requested,
    minimumDueAtMs: minimumDueAtMs,
    clamped: false,
  };
}

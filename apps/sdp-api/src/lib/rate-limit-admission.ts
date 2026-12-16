/**
 * The sliding-window rate limiter's admission math, isolated for formal
 * verification. `middleware/rate-limit.ts` is the only runtime caller.
 *
 * The counter store (`admitSlidingWindow`, `runtime/kv-redis.ts`) refuses a
 * request while
 *
 *     current + previous * weight >= maxRequests
 *
 * and admits (and increments `current`) otherwise. `current` is this window's
 * counter, `previous` the last window's, and `weight` the share of the
 * previous window still inside a true sliding window: it starts at 1 at the
 * window's first millisecond and falls linearly to 0 at its end
 * ({@link slidingWindowWeight}). When the store refuses,
 * `enforceRateLimit` reports {@link nextAdmissionAt} as the earliest instant a
 * retry could be admitted: the weight only falls, so the answer is when the
 * previous window's weighted share first leaves room, or the window's end,
 * where a fresh window starts empty.
 *
 * The verified invariant (`lsc check --backend=dafny rate-limit-admission.ts`,
 * LemmaScript/Dafny): under the store's own predicate, `nextAdmissionAt`
 *
 * 1. answers inside the current window — `windowStart <= r <= windowEnd`,
 * 2. answers an instant the store admits, or the window's end (the rollover
 *    where the fresh window's empty counter admits), and
 * 3. answers the *earliest* such instant — every earlier millisecond in the
 *    window is still refused.
 *
 * with the corollary ({@link nextAdmissionAtNeverEarlierUnderMoreLoad}) that
 * one more admitted request never moves the answer earlier. What is *tested*,
 * not proven: that the Redis script implements the predicate above
 * (`runtime/kv-redis.node.test.ts`), and that `enforceRateLimit` wires this
 * math to the store's counters and weights (`middleware/rate-limit.test.ts`).
 */

/**
 * The store's weight clock: the share of the previous window's counter still
 * inside a true sliding window `elapsed` milliseconds into the current one.
 * Falls linearly from 1 to 0 across the window and clamps at 0 beyond it.
 */
export function slidingWindowWeight(elapsed: number, windowMs: number): number {
  //@ verify
  //@ type \result real
  //@ requires windowMs > 0
  //@ ensures elapsed >= 0 ==> 0 <= \result && \result <= 1
  //@ ensures 0 <= elapsed && elapsed <= windowMs ==> \result === 1 - elapsed / windowMs
  return Math.max(0, 1 - elapsed / windowMs);
}

/** The counter pair the store refuses with, as `admitSlidingWindow` returns it. */
export interface SlidingWindowCounters {
  current: number;
  previous: number;
}

export interface NextAdmissionAtInput {
  maxRequests: number;
  windowStart: number;
  windowMs: number;
  admission: SlidingWindowCounters;
}

/** A rate-limit window's placement on the clock. */
export interface RateLimitWindow {
  windowStart: number;
  windowMs: number;
}

/**
 * The earliest instant a refused identifier could be admitted, assuming no
 * other admission meanwhile (another one only pushes it later — the corollary
 * below proves that direction). The estimate is `current + previous * weight`,
 * and only the weight moves: it falls linearly to zero across this window.
 * When even a zero weight leaves the current window full, nothing admits
 * before it ends.
 *
 * The caller passes the counters the store just refused with, so the estimate
 * at the window's first millisecond (weight 1) is at least `maxRequests`.
 */
export function nextAdmissionAt(input: NextAdmissionAtInput): number {
  //@ verify
  //@ requires input.windowMs > 0
  //@ requires input.admission.current >= 0 && input.admission.previous >= 0
  //@ requires input.admission.current + input.admission.previous >= input.maxRequests
  //@ ensures input.windowStart <= \result && \result <= input.windowStart + input.windowMs
  //@ ensures \result === input.windowStart + input.windowMs || input.admission.current + input.admission.previous * slidingWindowWeight(\result - input.windowStart, input.windowMs) < input.maxRequests
  //@ ensures forall(o: int, 0 <= o && o < \result - input.windowStart ==> input.admission.current + input.admission.previous * slidingWindowWeight(o, input.windowMs) >= input.maxRequests)
  const { maxRequests, windowStart, windowMs, admission } = input;
  const windowEnd = windowStart + windowMs;
  // The store admits while current + previous * weight < max, so the
  // previous window's weighted share must fall below this room.
  const room = maxRequests - admission.current;
  if (room <= 0 || admission.previous <= 0) {
    return windowEnd;
  }
  const elapsed = windowMs * (1 - room / admission.previous);
  return Math.min(windowEnd, windowStart + Math.max(0, Math.floor(elapsed) + 1));
}

/**
 * The verified corollary: one more admitted request never moves
 * {@link nextAdmissionAt}'s answer earlier ("another one only pushes it
 * later"). A proof-only lemma shaped as an executable function, so a test can
 * run it; the prover discharges it from {@link nextAdmissionAt}'s contract.
 */
export function nextAdmissionAtNeverEarlierUnderMoreLoad(
  window: RateLimitWindow,
  maxRequests: number,
  previous: number,
  current: number,
  extraCurrent: number
): boolean {
  //@ verify
  //@ requires window.windowMs > 0
  //@ requires previous >= 0 && current >= 0 && extraCurrent >= 0
  //@ requires current + previous >= maxRequests
  //@ ensures \result === true
  const lighter = nextAdmissionAt({
    maxRequests,
    windowStart: window.windowStart,
    windowMs: window.windowMs,
    admission: { current, previous },
  });
  const heavier = nextAdmissionAt({
    maxRequests,
    windowStart: window.windowStart,
    windowMs: window.windowMs,
    admission: { current: current + extraCurrent, previous },
  });
  return lighter <= heavier;
}

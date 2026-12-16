# Rate limit admission math (formally verified)

The sliding-window rate limiter's retry math lives here, isolated from the
middleware so it can be checked by a prover. The counter store
(`admitSlidingWindow` in `runtime/kv-redis.ts`) refuses a request while

    current + previous * weight >= maxRequests

and admits (and increments `current`) otherwise, with `weight` the share of
the previous window still inside a true sliding window
(`slidingWindowWeight`, clamped linear decay). When the store refuses,
`enforceRateLimit` reports `nextAdmissionAt` as the earliest instant a retry
could be admitted.

## The verified invariant

Under the store's own refuse predicate, `nextAdmissionAt`
(`nextAdmissionAt_ensures` in `rate-limit-admission.dfy`):

1. answers inside the current window — `windowStart <= r <= windowEnd`,
2. answers an instant the store admits, or the window's end (the rollover,
   where the fresh window starts empty and admits), and
3. answers the *earliest* such instant — every earlier millisecond in the
   window is still refused.

The corollary `nextAdmissionAtNeverEarlierUnderMoreLoad` proves that one more
admitted request never moves the answer earlier ("another one only pushes it
later").

## Proven vs tested

- **Proven** (Dafny 4.11 via LemmaScript, real-arithmetic model of the
  formula): the three clauses above and the corollary. The proof treats the
  store's predicate as a spec; the empty-bodied helper lemmas
  (`CrossingLower`, `CrossingUpper`, `DivMonotone*`, `SubMonotone`,
  `SubRevStrict`, `CancelW`, `ScaleWeight`, `ScaleAdmits`,
  `CrossingAnswerAdmits`, `EarlierOffsetRefuses`) decompose the nonlinear
  arithmetic into facts Z3 discharges reliably in clean contexts.
- **Tested, not proven** (vitest): that the Redis script implements the
  refuse predicate and weight clock (`runtime/kv-redis.node.test.ts`), and
  that `enforceRateLimit` wires this math to the store's counters and weights
  (`middleware/rate-limit.test.ts`). Spot values of `nextAdmissionAt` and
  `slidingWindowWeight` are covered by `rate-limit-admission.test.ts`.

## Re-running the check

    npm install -g lemmascript@latest   # once; provides `lsc`
    lsc check --backend=dafny src/lib/rate-limit-admission.ts

from `apps/sdp-api/` (Dafny must be on `PATH`). After editing the annotated
TypeScript, run `lsc regen` to refresh `rate-limit-admission.dfy.gen`, and
keep the `.dfy` proof file additions-only relative to it — never edit
generated files. The proof obligations carry no `assume` statements and no
`extern`/`havoc` escapes.

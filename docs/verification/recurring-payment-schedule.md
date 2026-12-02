# Verified invariant: recurring-payment collection schedule

Package: `@sdp/payments` — `src/recurring-payment-schedule-core.ts` (proof
artifacts: `recurring-payment-schedule-core.dfy.gen`, the merge base, and
`recurring-payment-schedule-core.dfy`, the source of truth with the proof
additions).

## The invariant

**SCHEDULE-MIN: a recurring payment is never scheduled to collect before its
minimum eligible boundary, and the next collection boundary is always strictly
in the future on the schedule's period grid.**

Concretely, for every call with a positive period:

1. `firstDueBoundaryAfterMs(dueMs, periodMs, nowMs)` returns a time strictly
   after `nowMs` (a collection is never computed at or before the moment it
   fires — an elapsed period is never caught up), and its result equals
   `dueMs + k * periodMs` for some whole `k >= 1` (it lands exactly on the
   period grid anchored at `dueMs`, at least one full period ahead).
2. `decideCollectionSchedule(requestedMs, minimumMs, clampToMinimum)` returns
   `scheduled_requested` only when `requestedMs >= minimumMs` (a request that
   would collect early is either clamped to the minimum, `scheduled_minimum`,
   or refused, `too_early`).

This is a money-movement guarantee: `firstRecurringPaymentDueAfter` decides
where the recurring-collection service (`apps/sdp-api` `services/payments/recurring-payments/collection.ts`)
reschedules after a refused collection and where a paused schedule resumes
(`lifecycle.ts`), and `resolveRecurringPaymentCollectionSchedule` gates
reschedule/replacement requests in `update.ts` ("nextCollectionDueAt cannot be
earlier than the next eligible collection"). Both feed collections that move a
customer's funds through the signing waists.

## What is proven, and how to re-run it

The two functions above are proven with
[LemmaScript](https://github.com/midspiral/LemmaScript) (the Dafny backend
models each `number` as an unbounded exact integer, which is faithful for the
epoch-millisecond and period-hour values these functions receive — all safe
integers at runtime). All 7 verification conditions are discharged:

```sh
npm install -g lemmascript@latest   # 0.6.18 at time of writing
lsc check --backend=dafny packages/sdp-payments/src/recurring-payment-schedule-core.ts
```

Expected: `Dafny program verifier finished with 7 verified, 0 errors`. From the
repository root, bare `lsc check --backend=dafny` verifies the same file
through the `LemmaScript-files.txt` batch list.

Toolchain rules honored here: the `.dfy` proof file is the source of truth and
was never deleted (changes go through `lsc regen`, which regenerates the
`.dfy.gen` merge base and three-way-merges the proof additions); the diff
between `.dfy.gen` and `.dfy` is additions-only (one helper lemma over the
generated `JSFloorDiv` floor-division model, plus guiding asserts); nothing is
proved from an `//@ assume`; no `//@ extern`/`//@ havoc` abstractions were
needed because the core is pure integer arithmetic (the ISO-string boundary
stays in `recurring-payment-lifecycle.ts`, outside the verified file).

One contract is stated in a restructured but logically equivalent form: the
on-grid clause is written as "the result equals `dueMs + k * periodMs` for
some integer `k >= 1`" rather than "`(result - dueMs) % periodMs === 0`". For
integers and a positive period the two are equivalent, but the `%`-on-a-product
form drove Z3 into nonterminating nonlinear arithmetic while the existential
with the witness supplied by an assert verifies in seconds. Nothing failed and
was then excused: the reform predates the passing proof and does not weaken
the claim.

## What is merely tested

- The ISO-string boundary — `new Date(...).getTime()` parsing and
  `.toISOString()` formatting — lives in `recurring-payment-lifecycle.ts`,
  outside the verification model. Its round-trip exactness for in-range epoch
  milliseconds is covered by the unit tests
  (`recurring-payment-lifecycle.test.ts`, `recurring-payment-schedule-core.test.ts`),
  not proven. The lifecycle functions pass the two parsed instants to the
  verified core unchanged, so the proven inequalities transfer to the strings
  exactly as far as `getTime` is faithful.
- A request whose `dueAt` does not parse yields `NaN`; `NaN < x` is false, so
  the original code (and the refactor, path-for-path) schedules it unchanged.
  `NaN` is outside the verification model (which is integer-only); the unit
  tests pin the clamping and staleness behavior around it instead.

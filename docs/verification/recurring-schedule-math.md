# Verified invariant: recurring-payment collection schedule math

What is formally verified, how, and how to re-run it. Verified with
[LemmaScript](https://github.com/midspiral/LemmaScript) (Dafny backend), a
verification toolchain for TypeScript: the annotated TS is transpiled to Dafny
and every contract is discharged by the prover — there is no trusted
assumption behind the proofs below.

## The invariant

In `packages/sdp-payments/src/recurring-schedule-math.ts`, for a recurring
payment with period `periodMs > 0` and epoch-millisecond times:

1. **A collection is never scheduled before the minimum** — one full period
   after the period start. `resolveRequestedCollectionScheduleMs` returns
   `scheduled_requested` only when the requested time is not before the
   minimum, `scheduled_minimum` (the clamp) only for an early request with
   clamping allowed, and `too_early` only for an early request without it. So
   whatever the caller resolves from a decision, a scheduled collection time
   is never before the minimum: money never leaves a customer's account for a
   period that has not elapsed.
2. **The cadence boundary is the first one strictly after `now`, on the
   period grid anchored at the schedule's start.** For
   `firstCollectionBoundaryAfterMs(dueMs, periodMs, nowMs)` the prover discharges:
   - `result > nowMs` — a boundary exactly at `now` counts as elapsed, so the
     next collection can never fire twice at one boundary;
   - `result >= dueMs + periodMs` — at least one full period is always
     scheduled, so a skipped period is never caught up;
   - `(result - dueMs) % periodMs === 0` — the boundary stays on the
     schedule's period grid, so cadence never drifts;
   - `result - periodMs <= nowMs || result === dueMs + periodMs` — no payable
     boundary is skipped: unless the result is the very first boundary, one
     period before it has already elapsed.

Together with the caller `resolveRecurringPaymentCollectionSchedule` in
`packages/sdp-payments/src/recurring-payment-lifecycle.ts` (which passes
`Date#getTime` values through unchanged and returns the requested string or
the minimum verbatim), these bound when money can next leave: neither the
clamp decision nor the skip-ahead arithmetic can produce an early or
double-fired collection.

These functions are the sole implementation of that timing — the lifecycle
module delegates to them, so the proof covers the code that runs.

## Why a proof (and what was merely tested)

The pointwise cases in `packages/sdp-payments/src/recurring-payment-lifecycle.test.ts`
pin three instants and one clamp shape; the invariant is quantified over
every `dueMs`, `periodMs` and `nowMs`, which is exactly what a pointwise test
cannot establish. Nothing in this repo had been formally verified before.

## What is outside the proof

- **Date parsing and formatting.** `new Date(...).getTime()` and
  `toISOString()` are not in the verification model; the proven contracts are
  over epoch milliseconds, and the lifecycle wrapper's string handling is
  covered by ordinary tests only.
- **The 64-bit float reality of `number`.** The prover models `number` as an
  unbounded integer. The proofs hold for all integer inputs; they say nothing
  about values past 2^53 or about `NaN` (a `NaN` time fails the
  `periodMs > 0`-guarded comparison path the same way it did before this
  module existed — behavior unchanged, and covered by tests only).

## Re-running

Prerequisites: Node.js >= 18, Dafny >= 4.x on PATH, and
`npm install -g lemmascript` (verified with lemmascript 0.6.19,
Dafny 4.11.0).

```sh
# one file: generation + additions-only check + the prover
lsc check --backend=dafny packages/sdp-payments/src/recurring-schedule-math.ts

# every verified file (the list CI batches over)
lsc check --backend=dafny
```

`LemmaScript-files.txt` at the repo root lists the verified files for batch
mode. After editing the TypeScript, run `lsc regen --backend=dafny
packages/sdp-payments/src/recurring-schedule-math.ts` — never regenerate from
scratch: `recurring-schedule-math.dfy` holds the proof additions (the
`JSFloorDivBounds` lemma and the boundary case split) that must survive. The
diff between `recurring-schedule-math.dfy.gen` (generated, never edited) and
`recurring-schedule-math.dfy` stays additions-only; `lsc check` enforces it.

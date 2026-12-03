# Formal verification: recurring collection timing

What is verified, how, and how to re-run it.

## The invariant

**A recurring payment never collects earlier than one full period after its
period start, and its first collection after any moment lands exactly on the
schedule's own period grid, strictly in the future.**

Concretely, over epoch-millisecond values (the domain the callers produce —
positive integral periods and 1970-or-later timestamps), the pure core in
[`src/recurring-collection-timing.ts`](src/recurring-collection-timing.ts)
proves, for every input satisfying its contract:

1. `minimumCollectionDueAtMs(periodStartAtMs, periodMs)` is exactly
   `periodStartAtMs + periodMs` — the single definition of "earliest eligible
   collection".
2. `firstCollectionDueAfterMs(dueMs, periodMs, nowMs)` returns a value that is
   - strictly after `nowMs` (an elapsed or current boundary is never "caught
     up" — a skipped period is forfeited),
   - exactly on the period grid counted from `dueMs`: it is
     `dueMs + k * periodMs` for some whole `k >= 1` (at least one full period
     after the anchor).
3. `resolveCollectionScheduleMs(request, minimumDueAtMs)` returns a resolution
   where the minimum is never shifted, an admitted collection is never before
   the minimum, an unclamped admitted collection's time is the minimum when
   the request was clamped, and a refusal is never marked as clamped.

A violation of (2) or (3) would let the collector charge a customer twice
inside one period, or at an arbitrary time off the schedule's own grid; a
violation of (1) would silently redefine "earliest eligible collection" for
everything built on it. The production entry points are the wrappers in
[`src/recurring-payment-lifecycle.ts`](src/recurring-payment-lifecycle.ts):
`nextRecurringPaymentCollectionDueAt`, `firstRecurringPaymentDueAfter` and
`resolveRecurringPaymentCollectionSchedule`, which decide when the recurring
payments collector charges and what a schedule-update request may ask for.

## Why formal verification

The example-based tests in
[`src/recurring-payment-lifecycle.test.ts`](src/recurring-payment-lifecycle.test.ts)
check three concrete dates; they cannot establish that the boundary arithmetic
holds *for every input* — and this arithmetic sits on an attacker-reachable,
money-moving path. The proofs close that gap: they are machine-checked for
all values in the contracts' domain, not sampled.

## Toolchain and re-running

The proofs are written in [LemmaScript](https://github.com/midspiral/LemmaScript)
(`npm install -g lemmascript`) and verified with the Dafny backend
([Dafny](https://dafny.org/) 4.x on PATH, which needs `z3` from its release
bundle).

```sh
lsc check --backend=dafny packages/sdp-payments/src/recurring-collection-timing.ts
```

`lsc check` regenerates `src/recurring-collection-timing.dfy.gen`, checks that
the diff between it and `src/recurring-collection-timing.dfy` is
additions-only, and runs the Dafny prover over the annotated contracts. A
clean run ends with `Dafny program verifier finished with 7 verified,
0 errors` and exit status 0.

- `src/recurring-collection-timing.dfy.gen` is generated — never edit it.
- `src/recurring-collection-timing.dfy` carries the proof additions (an
  empty lemma body is a valid proof when the SMT solver discharges the
  contract directly). After editing the TypeScript, run `lsc regen
  --backend=dafny packages/sdp-payments/src/recurring-collection-timing.ts`
  to re-merge; never delete the `.dfy` file, which would drop all proof work.
- The repo-root `LemmaScript-files.txt` lists the verified file, so a bare
  `lsc check` in the repo root verifies it in a batch.

## What is proved, and what is only tested

**Proved** (Dafny, all inputs in the contracts' domain — positive integral
periods, non-negative epoch-millisecond times): the three properties above.

**Stated as part of the contracts, not separately verified:** that the
wrapper functions pass the core exactly the domain the contracts describe
(they guard with `Number.isInteger` / `Number.isFinite` / `>= 0` and route
everything else — non-positive or fractional periods, unparseable dates — to
the pre-verification arithmetic, unchanged).

**Only tested** (example cases in
`src/recurring-collection-timing.test.ts` and
`src/recurring-payment-lifecycle.test.ts`): the fallback behavior for inputs
outside the contracts' domain, the string/`Date` conversion at the wrapper
boundary, and the resoluteness of each decision branch. These are samples,
not proofs.

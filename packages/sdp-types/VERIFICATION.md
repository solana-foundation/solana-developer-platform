# Formal verification: the canonical decimal spelling

`normalizeDecimalString` (`src/decimal-normalize.ts`) is the canonical spelling
of a decimal money amount: no leading integer zeroes, no trailing fraction
zeroes, no bare point. The API's Idempotency-Key fingerprints
(`apps/sdp-api/src/lib/idempotency.ts`), the API's amount schema
(`src/operations.ts`), and the dashboard's browser keys
(`apps/sdp-web/src/lib/idempotency.ts`) all spell amounts with it, so **one
intent gets one key** on either side: `"1.0"`, `"01"` and `"1"` are one
amount and one key.

That invariant is formally verified — machine-checked for **every** input, not
tested for a sample — with [LemmaScript](https://github.com/nousresearch/lemmascript)
(`lsc`) against the Dafny backend.

## What is proven

The contract has five clauses. Two live in the function's `//@ ensures`
annotation; the other three are lemmas in the proof file (see "Why the clause
split", below).

| #   | Clause                                                                                                                                                                                                                               | Where                                          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| 1   | **Fixed point.** `normalizeDecimalString(normalizeDecimalString(v)) == normalizeDecimalString(v)` for _every_ string `v` — garbage included. Re-normalizing a stored fingerprint or browser key from an earlier era changes nothing. | lemma `LFunctionFixedPoint`                    |
| 2   | **Canonicity.** A valid spelling (the amount schema's `^\d+(\.\d+)?$`) maps to a canonical decimal.                                                                                                                                  | `//@ ensures` on the function                  |
| 3   | **Value preservation.** A valid spelling maps to the same amount: `decimalValue(\result) == decimalValue(value)`.                                                                                                                    | `//@ ensures` on the function                  |
| 4   | **No collisions.** Two valid spellings whose outputs agree have equal amounts: different amounts never share a key.                                                                                                                  | lemma `LFunctionOneIntentOneKey` (⇒ direction) |
| 5   | **Canonicity is unique.** Two valid spellings of equal amounts have equal outputs: one amount always yields one spelling.                                                                                                            | lemma `LFunctionOneIntentOneKey` (⇐ direction) |

Together 4 and 5 say the canonical spelling is exactly the amount's unique
canonical representative — the "one intent, one key" property, in both
directions.

### Why the clause split

Dafny checks every call — including a call inside a function's own
postcondition — against a `decreases` measure. Clauses 1, 4 and 5 mention the
function itself, and a fixed-point clause admits no well-founded measure: a
fixed point makes every candidate measure stand still. The clauses are
therefore carried by top-level lemmas about the verified function
(`LFunctionFixedPoint`, `LFunctionOneIntentOneKey`), which Dafny proves from
the function's definitional axiom plus the model lemmas.

### Behavior is preserved verbatim, garbage included

The isolation is a refactor, not a change: the original destructured
`value.split(".")` and kept only the second segment, so a string with a second
dot drops everything after it (`"1.2.3"` → `"1.2"`). The verified spelling
reproduces exactly that (`tail.indexOf(".")` finds the second dot), so a
fingerprint or browser key stored by an earlier release still matches on
replay — for valid spellings _and_ for the multi-dot garbage the amount schema
would refuse anyway. The proof models that segment as `SecondSegment` and
proves it never contains a dot (`LSecondSegmentDotFree`), which is what makes
the fixed-point lemma go through for every input. Equivalence with the
original was additionally checked differentially over every string of length
≤ 5 over `{., 0, 1, 2}` plus 200,000 randomized longer strings: 0 mismatches.

### What is proven vs. what is tested

- **Proven** (machine-checked, all inputs): clauses 1–5 above; the strip
  helpers are idempotent and value-preserving; digit runs of equal value and
  equal length are equal; canonical segments are injective for their value;
  the runtime loop counters walk the model's recursion exactly.
- **Tested** (example inputs, in the repo's usual test suites): the module's
  behavior on representative spellings (`"1.0"`, `"01"`, `""`, garbage) via
  the consumers' tests. Testing alone cannot establish clauses 1, 4 or 5 —
  they quantify over all strings.

No `//@ assume` is used anywhere; the proof has no axioms beyond Dafny's and
LemmaScript's own.

## How to re-run

```sh
lsc check --backend=dafny packages/sdp-types/src/decimal-normalize.ts
```

Expected output: `Dafny program verifier finished with 90 verified, 0 errors`.

- `lsc` is LemmaScript's CLI (`pnpm view lemmascript version` for the current
  release; this proof was verified with 0.6.24).
- The Dafny backend binary must be on `PATH` (verified with Dafny 4.11.0).

### Files

- `src/decimal-normalize.ts` — the isolated function with its annotated
  contract (`//@ verify`, `//@ pure`, `//@ inline-ensures`).
- `src/decimal-normalize.dfy.gen` — generated by `lsc` from the TS
  annotations; **never hand-edit**. Regenerate with
  `lsc regen src/decimal-normalize.ts` after editing the TS.
- `src/decimal-normalize.dfy` — the proof: the ghost model (digit runs, place
  values, canonical shapes) plus the lemmas. Diffed against `.dfy.gen` it is
  additions-only; `lsc regen` re-merges the additions automatically.
- `src/idempotency.ts` — points importers at
  `@sdp/types/decimal-normalize` (ADR 0010 bans re-exports).

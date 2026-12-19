# Verified: the decimal canonical form behind Idempotency-Key fingerprints

Date: 2026-12-19
Status: Proven (LemmaScript 0.6 / Dafny backend, 30 verified, 0 errors)

## What is verified

`normalizeDecimalString` (`packages/sdp-types/src/decimal-canonical.ts`) turns
the decimal spellings callers send — `"1.0"`, `"01"`, `"1"`, `"1.500"`, `""` —
into one canonical text per amount. It is the function the API's
Idempotency-Key fingerprints and the dashboard's browser keys both spell
amounts with, so the replay contract of
[ADR 0009](../decisions/0009-idempotency-keys.md) rests on it meaning exactly
one amount. Two machine-checked theorems, stated as `ensures` clauses and
proved for **all** strings, not examples:

1. **Canonical form (idempotence).** Re-normalizing never changes the text:
   `normalize(normalize(s)) === normalize(s)`. Normalizing once at ingress and
   again at fingerprint time cannot disagree.
2. **One amount, one key.** Two spellings normalize equal **exactly when**
   their canonical integer and stripped fraction cores agree — so `"1.0"`,
   `"01"` and `"1"` share one fingerprint, while `"1.01"` never collides with
   `"1"`. The forward direction (equal cores ⇒ equal key) says no intent is
   split across keys; the reverse (equal key ⇒ equal cores) says no two
   different amounts share a key.

Together these make the canonical spelling a _proper_ canonical form: a
representative per amount, stable under re-normalization, with no accidental
collisions.

## How it is verified

The file is set up for [LemmaScript](https://github.com/Lemmana/LemmaScript)
brownfield mode (`lsc check --backend=dafny`, registered in
`LemmaScript-files.txt` at the repo root):

- The production implementation stays loop-based and runtime-only.
- `model*` functions in the same file give a pure, recursive specification of
  each helper (`modelIntegerPart`, `modelStripLeadingZeros`, …).
- Every production helper carries a checked `ensures` bridge to its model, so
  the Dafny facts hold of the shipped code, not just of the model.
- The theorems are proved over the models; the bridges carry them to the code.
  The proof additions in `decimal-canonical.dfy` (dot-freeness, strip fixed
  points, concat injectivity) are kept additions-only against the generated
  `decimal-canonical.dfy.gen`.

The extraction from `idempotency.ts` was behavior-preserving: the `split(".")`
destructuring became explicit index scans that read the same two segments
(everything before the first dot, then up to the second), and the leading-zero
loop gained an explicit `start + 1 < integer.length` guard that matches the
old out-of-range-`undefined` behavior exactly. The existing example-based
tests (API fingerprint tests, dashboard browser-key tests) pin the refactor.

## Scope notes

- Verified over LemmaScript's default string semantics (sequences of Unicode
  scalars). The code compares only against ASCII `"0"`, `"9"` and `"."`, and
  those comparisons agree between the model and JavaScript's UTF-16 code-unit
  comparisons; characters outside ASCII never equal any of them.
- The theorem functions (`theoremNormalizeIsIdempotent`,
  `theoremNormalizeEquivalence`) are pure specifications — lsc proves their
  `ensures` clauses; nothing in them runs at runtime.
- There is no `//@ assume` in the file: every claim, including the loop
  invariants, is discharged by the verifier.

## Re-running

```sh
export PATH="/path/to/dafny:$PATH"   # Dafny 4.11.0
lsc check --backend=dafny packages/sdp-types/src/decimal-canonical.ts
# or, to verify every registered file:
lsc check
```

Expected: `Dafny program verifier finished with 30 verified, 0 errors`.
After editing the TypeScript, run `lsc regen
packages/sdp-types/src/decimal-canonical.ts` and keep the `.dfy` diff
additions-only.

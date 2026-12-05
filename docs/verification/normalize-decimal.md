# Formally verified: the canonical decimal spelling (`normalizeDecimalString`)

Every Idempotency-Key fingerprint in the API, every dashboard browser key, every
recurring-payment amount-change check and the operations zod schemas spell an
amount with `normalizeDecimalString`
([`packages/sdp-types/src/idempotency.ts`](../../packages/sdp-types/src/idempotency.ts)):
`"1.0"`, `"01"` and `"1"` must all become `"1"`, or the same payment intent
could take two keys and a retry could double-charge. A bug here is silent and
expensive, so the function is formally verified with
[LemmaScript](https://github.com/midspiral/hono-lemmascript) (Dafny backend) and
differentially tested against the implementation it replaced.

## What is proven

LemmaScript translates the annotated TypeScript to Dafny and checks the proofs in
[`packages/sdp-types/src/idempotency.dfy`](../../packages/sdp-types/src/idempotency.dfy)
against it (Dafny 4.11.0: **115 verified, 0 errors**). The annotations are
`//@ verify` (opt in) and `//@ pure` (the function reads nothing but its
argument) on `normalizeDecimalString` and `isAsciiDigit`; there are no
preconditions on the TypeScript side, so every theorem below holds for **every
string input**, including strings with several dots, signs, whitespace or
non-ASCII characters.

- **T1 — Fixed point.** `normalizeDecimalString(normalizeDecimalString(s)) ===
  normalizeDecimalString(s)` for every string `s`. One pass canonicalizes;
  a second changes nothing. (`FixedPoint` and its supporting
  `NormalizedSplitsBack` lemmas.)

- **T2 — Canonical output shape.** For every input `s`, the output `t`
  `normalizeDecimalString(s)` satisfies the stop conditions the loops are
  supposed to reach: the integer part has length ≤ 1, or does not start with
  `'0'`, or starts with `'0'` followed by a non-digit (the loop stops at
  non-digit noise, so `"0a"` keeps its zero); the fraction part is empty or does
  not end in `'0'`. When the input's parts are digit-only (`IsDigits`, the
  grammar the decimal callers produce), the output is fully canonical: the
  integer part is `"0"` or starts with a nonzero digit, and the fraction part
  never ends in `'0'`. (`CanonicalOutputStops`, `CanonicalOutputDigits`,
  `AtMostOneDot`.)

- **T3 — Same value if and only if same string (the headline).** For inputs
  matching the decimal grammar `^\d+(\.\d+)?$` — the shape every amount-taking
  caller produces — the canonical spellings `normalizeDecimalString(a) ===
  normalizeDecimalString(b)` hold exactly when the two strings denote the same
  decimal value, where value is real arithmetic: integer digits times their
  place, plus fraction digits over their place. In particular distinct values
  always get distinct canonical strings, so fingerprints cannot collide across
  amounts. (`ValuePreserved` — normalization preserves the value — and
  `SameStringSameValue` / `SameValueSameString`.)

Honest scope notes:

- The general-output-shape claim ("integer part is `"0"` or starts with a
  nonzero digit") is **false** for arbitrary inputs: the leading-zero scan
  stops at the first non-digit, so `normalizeDecimalString("0a") === "0a"`.
  T2 is therefore stated as the stop-condition form for every input plus the
  digit-only form for real amounts. T3's two directions are exactly what the
  fingerprint needs; the converse (same value ⇒ same string) is what makes
  `"1.0"` and `"1"` one amount.
- The proofs reason about a Dafny model of JavaScript strings (UTF-16 code
  units) and of the function's loops, translated by LemmaScript from the very
  TypeScript that runs — the by-method function is checked as a refinement of
  its annotated body, not rewritten. What is _not_ machine-checked is the
  LemmaScript translation itself and the behavior of JavaScript
  `indexOf`/`slice` beyond the model.

## What is tested

The proofs cover the verified function's logic, not the fact that the checked-in
TypeScript behaves the way the proofs say. Two guards close the gap:

- **Differential test** (`apps/sdp-api/src/lib/idempotency.test.ts`): the
  function was isolated for verification with a minimal, behavior-preserving
  shape change (part extraction moved from `split(".")` destructuring to
  `indexOf`/`slice`, plus a bounds guard on the leading-zero scan). The test
  embeds the pre-verification implementation verbatim and pins the current
  implementation to it on an exhaustive corpus (every string of length ≤ 5 over
  a discriminating alphabet: digits at both ends, the separator, a leading-zero
  trap, non-decimal noise) and on randomized unicode inputs. If the verified
  shape ever diverges from the original behavior, the test fails.
- **Fixed-point test**: `normalize` ∘ `normalize` = `normalize` over the same
  corpus, mirroring T1 at the runtime level.

## Re-running the verification

Requires [LemmaScript](https://www.npmjs.com/package/lemmascript) (`lsc`) and
Dafny 4.x on `PATH`.

```sh
lsc check --backend=dafny packages/sdp-types/src/idempotency.ts
```

`check` regenerates the Dafny translation, merges the hand-written proofs in
`idempotency.dfy` (additions-only against the generated base `idempotency.dfy.gen`),
verifies everything, and fails if the proof file drifted or a proof broke. The
verified file is listed in [`LemmaScript-files.txt`](../../LemmaScript-files.txt)
so CI-style batch checks (`lsc check --backend=dafny` with no file argument) pick
it up.

After editing the TypeScript, run `lsc regen --backend=dafny
packages/sdp-types/src/idempotency.ts` to re-merge the proof file; never edit
`idempotency.dfy.gen` or delete `idempotency.dfy` (the proofs live there).

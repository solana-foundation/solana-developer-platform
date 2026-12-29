# Formal verification in `@sdp/types`

One invariant of this package is machine-checked with
[LemmaScript](https://www.npmjs.com/package/lemmascript) (0.6.x, Dafny backend).
This file names it, states exactly what is proved versus what is only tested,
and shows how to re-run the check.

## The invariant: `normalizeDecimalString` is a projection onto a canonical form

`normalizeDecimalString` (`src/idempotency.ts`) spells one decimal amount one
way: it is the amount-equality backbone of the Idempotency-Key fingerprints
(`apps/sdp-api/src/lib/idempotency.ts`), the dashboard's browser keys
(`apps/sdp-web/src/lib/idempotency.ts`), recurring-payment amount comparison,
custody signing, and the Earn intent fingerprints. Its verified invariant:

> For every string `s`, `normalizeDecimalString(normalizeDecimalString(s)) ===
> normalizeDecimalString(s)` — re-normalizing any spelling, however many times
> it has been normalized before, changes nothing.

The proof factors through `isCanonicalDecimalSpelling`, the predicate this
package exports as the definition of a canonical decimal spelling:

1. **The output is always canonical.** For every string,
   `isCanonicalDecimalSpelling(normalizeDecimalString(s))` holds — no leading
   integer zeroes, no trailing fraction zeroes, no bare point.
2. **Canonical spellings are fixed points.** For every string,
   `isCanonicalDecimalSpelling(s) ⟹ normalizeDecimalString(s) === s`.
3. **Therefore idempotence** (1 + 2): re-normalizing is the identity on every
   string, whatever it holds — extra dots, non-digits, whitespace, surrogates.

The Dafny proof lives in `src/idempotency.dfy` (kept next to the generated
`src/idempotency.dfy.gen`): the function body is checked against
`normalizeDecimalString_fun_spec` by Dafny's `function … by method`, and the
three lemmas above are `NormalizeDecimalStringIsCanonicalSpelling`,
`CanonicalDecimalSpellingIsFixedPoint` and `NormalizeDecimalStringIsIdempotent`.

## Proved versus tested

**Proved** (machine-checked, no assumptions — no `assume`, axioms only from the
generated spec of `indexOf`-style search and the TS semantics):

- canonicality of the output, for every string;
- the fixed-point property, for every canonical spelling;
- idempotence, for every string;
- loop bounds and termination of the two index scans (the `invariant` /
  `decreases` lines on the `while` loops in `src/idempotency.ts`).

**Tested, not proved** — covered by property tests
(`apps/sdp-api/src/lib/decimal-normalization.property.test.ts`, fast-check)
and not by the verifier:

- **Value preservation**: for well-formed decimal spellings (digits with at
  most one dot, optional), the result spells the same amount as the input,
  checked against an independent `bigint` model of the parsed value. The
  contract is stated as an unverified `//@ contract` annotation on the source.
  Garbage inputs are intentionally out of scope: `"1.2.3"` normalizes to
  `"1.2"` and `" 1 "` keeps whitespace, so "same amount" is only meaningful
  for well-formed decimals.
- Runtime smoke tests of the three proved properties themselves, over
  `fast-check`-generated samples (a verifier bug would show up as a test
  failure; the proof remains the authority).

The TS source needed a strictly behavior-preserving reshape to fit the
verified fragment: `value.split(".")` became `indexOf`/`slice` (split is only
axiomatic in the Dafny backend), the character tests go through
`isAsciiDigitAt(s, index)` (`charCodeAt`, with explicit bounds), and the loops
carry `invariant`/`decreases` annotations. Equivalence was checked by case
analysis (multi-dot, empty, and trailing-dot inputs included) and is pinned by
the property tests.

## Re-running the check

```sh
npm install -g lemmascript@latest   # once; 0.6.x needs a Dafny backend on PATH
export PATH="$HOME/toolchain/dafny:$PATH"   # Dafny 4.x
lsc check --backend=dafny packages/sdp-types/src/idempotency.ts
```

`lsc check` regenerates `src/idempotency.dfy.gen` from the source, merges it
with the hand-written proof bodies in `src/idempotency.dfy` (the merge is
additions-only: a `.dfy.gen` line may never change or disappear), and runs
`dafny verify`. All verification conditions must pass with 0 errors — as of
this writing, 50/50.

After editing the TypeScript source, run `lsc regen --backend=dafny
packages/sdp-types/src/idempotency.ts` (never delete or hand-edit the
`.dfy`/`.dfy.gen` files), re-complete any proof obligations the edit opens in
`src/idempotency.dfy`, and re-run `lsc check`.

`LemmaScript-files.txt` at the repository root lists the verified sources;
add a line there when annotating another file.

# Formal proof: `normalizeDecimalString` is idempotent

`normalizeDecimalString` (`packages/sdp-types/src/decimal-string.ts`) maps a
decimal string to its canonical spelling. The invariant verified here is the
**canonical-form fixed point**:

```
normalizeDecimalString(normalizeDecimalString(value)) === normalizeDecimalString(value)
```

for **every** string, whatever it holds. This is what makes the function safe
as the Idempotency-Key fingerprint's amount speller: once an amount is in
canonical form, re-normalizing it — from either side of the API/dashboard
boundary, after any round trip — cannot change it, so `"1.0"`, `"01"` and `"1"`
are one intent with one key.

## What is verified

The generated Dafny model (`decimal-string.dfy.gen`) translates the TypeScript
body into a Dafny `function by method`. The proof additions in
`decimal-string.dfy` supply:

- the mathematical meaning of the function (`normalizeDecimalString_fun_spec`):
  split on the first `.`, strip leading integer zeroes and trailing fraction
  zeroes, and rejoin — Dafny checks the compiled body computes exactly this;
- `FunSpecFixedPoint` and its supporting lemmas, which discharge the fixed
  point above;
- an axiom-free model of JavaScript's `String.prototype.split` for the
  single-character delimiter (`dafny/string-split.dfy`), replacing the weak
  axiomatic preamble that ships with the tool.

`lsc check` verifies the whole file (53 obligations, 0 errors) with Dafny
4.11.0 as the backend.

## What is not verified

- **The `"1.0"` / `"01"` / `"1"` collapse is pinned by unit tests, not proof.**
  The idempotence theorem says the canonical form is a fixed point; it does not
  by itself prove *which* spelling each class of inputs collapses to. The
  concrete spellings are locked by `apps/sdp-api/src/lib/idempotency.test.ts`.
- `canonicalJson` (also in the Idempotency-Key path) is out of the model — it
  allocates objects and sorts keys, which the string model does not cover.

## Re-running

```sh
export PATH="/path/to/dafny/bin:$PATH"   # Dafny 4.11.0
lsc check                                # from packages/sdp-types/
```

`lsc check` with no argument verifies every entry of
`LemmaScript-files.txt` (the manifest naming the proof sources and their
timeouts). After editing `src/decimal-string.ts`, run `lsc regen` — never edit
`decimal-string.dfy.gen` by hand; the proof lives only in the additions block
of `decimal-string.dfy` (the diff against `.dfy.gen` is additions-only by
construction).

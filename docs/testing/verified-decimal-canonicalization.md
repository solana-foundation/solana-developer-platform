# Verified decimal canonicalization (`normalizeDecimalString`)

`normalizeDecimalString` in
[`packages/sdp-types/src/idempotency-decimal.ts`](../../packages/sdp-types/src/idempotency-decimal.ts)
is the canonical spelling every Idempotency-Key money fingerprint is built on:
the API's fingerprint builders hash it into their canonical request bodies
(`apps/sdp-api/src/lib/idempotency.ts`), the dashboard's browser keys spell
amounts with it (`apps/sdp-web/src/lib/idempotency.ts`), and recurring-payment
amount comparison decides "did the amount change" by comparing two of its
outputs. A collision or instability there would attach one stored response to
two different money intents, so the function is formally verified with
[LemmaScript](https://github.com/midspiral/LemmaScript) (Dafny backend), not
just example-tested.

## What is verified

The proof (43 Dafny verification goals, 0 errors) pins three properties:

- **Functionality.** The result always equals `CanonicalSpelling(value)`, a
  fully defined spec function: split at the first dot (the whole string when
  there is none), take the fraction as the text between the first and second
  dot, strip leading integer zeroes while a digit follows, strip trailing
  fraction zeroes, render with one dot or no fraction. The implementation's
  two loops are tied to the spec's `CanonicalIntWithin` and
  `StripTrailingWithin` walk-by-walk, so the shipping code and the model
  cannot drift apart silently.
- **Stability (fixed point).** `CanonicalSpelling(CanonicalSpelling(value)) ==
  CanonicalSpelling(value)`: normalizing an already-canonical spelling is the
  identity. A replay re-derives the same fingerprint from the stored request,
  which is what makes the stored response findable.
- **No collision at the parts level.** Equal canonical outputs imply equal
  canonical integer and fraction texts (`CanonicalSpellingInjective`). Two
  different amounts therefore never render to one spelling: their canonical
  digit texts differ, so the pre-hash bodies differ.

## What is tested instead of proven

The proof models UTF-16 strings and the ASCII digit test exactly, but it does
not formalize the numeric reading of digit strings ("the integer `12` and the
fraction `05` denote 12.05"). The textual no-collision property above reduces
value collisions to identical canonical digit texts; the step from there to
"same decimal value" is argued, and pinned by examples in
[`idempotency-decimal.test.ts`](../../packages/sdp-types/src/idempotency-decimal.test.ts)
(leading/trailing zero stripping, `"1.0"`/`"01"`/`"1"` collapsing,
`"1.2.3"` keeping the first fraction, empty and bare-point inputs, sign
prefixes). The runtime behavior of `indexOf`/`slice` itself is the toolchain's
JavaScript string semantics, not V8's.

## Why the source moved

The function was extracted from `packages/sdp-types/src/idempotency.ts` with
two behavior-preserving rewrites the verifier's fragment requires:

- the `split(".")` destructuring became `indexOf` + `slice` (identical
  semantics, including `"1.2.3"` keeping only the first fraction and `""` /
  `"."` mapping to `"0"`);
- `isAsciiDigit`'s `undefined` case became an explicit `start + 1 < length`
  guard (the old form answered `false` for the out-of-range read; the new
  guard never makes the read).

Importers now name `@sdp/types/idempotency-decimal` directly; the exports map
entry is the public surface (ADR 0010 bans re-exports).

## Files

- `packages/sdp-types/src/idempotency-decimal.ts` — the program; source of
  truth for the code. `//@ verify` opts the two functions in.
- `packages/sdp-types/src/idempotency-decimal.dfy.gen` — generated Dafny;
  never edit.
- `packages/sdp-types/src/idempotency-decimal.dfy` — the `.gen` plus
  hand-written proof additions (spec functions and lemmas); source of truth
  for the proof. The diff against `.gen` must stay additions-only, and added
  lines may not use `assume`, `{:axiom}` or friends — `lsc check` enforces
  both.
- `LemmaScript-files.txt` — the registry of verified files with the
  verification timeout; CI checks each entry.

## Re-running the proof

```sh
npm install -g lemmascript@latest   # provides `lsc` (npm is fine here; the repo itself is pnpm-only)
# Dafny 4.11.0 must be on PATH (self-contained binary works)
lsc check --backend=dafny packages/sdp-types/src/idempotency-decimal.ts
```

`lsc check` regenerates the `.gen`, enforces the additions-only proof diff and
runs Dafny; it must print `0 errors`. After editing the TypeScript, run
`lsc regen --backend=dafny packages/sdp-types/src/idempotency-decimal.ts` —
never delete the `.dfy`, which would drop the proof. Single-lemma iteration:

```sh
dafny verify --unicode-char:false --allow-deprecation \
  --filter-symbol=CanonicalSpellingInjective packages/sdp-types/src/idempotency-decimal.dfy
```

The example tests run with the package: `pnpm --filter @sdp/types test`.

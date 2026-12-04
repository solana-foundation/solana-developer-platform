# Verified invariant: one canonical decimal spelling per amount

`normalizeDecimalString` (`packages/sdp-types/src/idempotency.ts`) spells a
decimal amount canonically: no leading integer zeroes, no trailing fraction
zeroes, no bare point. The API's Idempotency-Key fingerprints
(`apps/sdp-api/src/lib/idempotency.ts`), the dashboard's browser keys
(`apps/sdp-web/src/lib/idempotency.ts`, `canonicalDecimalAmount`) and the
`decimal` schema in `packages/sdp-types/src/operations.ts` all spell amounts
with it, so **one intent gets one key on either side**. That "one intent, one
key" property is the invariant verified here.

## What is machine-checked

LemmaScript (`lsc`, npm `lemmascript`) translates the TypeScript annotations in
`packages/sdp-types/src/idempotency.ts` into Dafny
(`packages/sdp-types/src/idempotency.dfy.gen`) and verifies the hand-written
proof (`packages/sdp-types/src/idempotency.dfy`, additions-only over the
generated file) with Dafny 4.9.0. All 260 verification obligations pass:

1. **Canonicity** — the function's `ensures`: on a valid decimal spelling, the
   result is nonempty and canonical (`IsCanonicalDecimal`: no leading zero
   beyond the single `"0"`, no trailing fraction zero, no bare point).
2. **Idempotence** — `ValidIdempotent`: the canonical form re-normalizes to
   itself, `N(N(v)) == N(v)`.
3. **Uniqueness** — `OneIntentOneKey`: for valid spellings `v`, `w`,
   `SameAmount(v, w) <==> N(v) == N(w)`, where `SameAmount` is equality of the
   amounts as exact scaled integers: with `S(i, f)` the integer value of the
   digit string `i + f`,
   `S(IntPart(v), FracPart(v)) · 10^|FracPart(w)| == S(IntPart(w), FracPart(w)) · 10^|FracPart(v)|`.
   So two spellings normalize to the same text exactly when they denote one
   amount — `"1.0"`, `"01"` and `"1"` collide, `"10"` and `"1.0"` do not.

The proof's ghost model keeps everything at string and integer level: the
generated `requires` mirror the spelling grammar (nonempty, digits with at most
one dot, at least one digit); `IntPart`/`FracPart` walk the string;
`StripLeadingZeros`/`TrimTrailingZeros`/`Assemble` model the canonicalization;
amounts are integers only (`IntPartValue` of the concatenated digit string), so
no real division and no deep nonlinear products reach the solver. The `by
method` block on `normalizeDecimalString` ties the real mechanics — `indexOf`
field extraction, the two strip loops — to the ghost spec, so the shipped
implementation, not just the model, carries the guarantee.

The function declares the grammar as `requires`: the invariant is claimed on
valid decimal spellings only. Every production caller validates first (the
`decimal` zod schema rejects anything else before its `.transform` runs).

## What is tested, not proven

- **Total idempotence on invalid strings** (`"0x"`, `"."`, `""`) is not part of
  the invariant. The refactored field extraction agrees with the original
  `split`-based implementation on every input — exhaustively over all strings
  of length ≤ 6 on `{0, 1, 9, ., x}` (15,625) and differentially fuzzed beyond
  that — but that agreement is a test result, not a theorem. A prefix of the
  sweep runs in `apps/sdp-api/src/lib/idempotency.test.ts`.
- The behavior tests pin canonicity/idempotence/uniqueness on representative
  spellings; they are mirrors of the proof, not substitutes for it.

## Re-running

```sh
# Translate annotations and verify (additions-only diff of the .dfy enforced):
PATH=<dafny-dir>:$PATH lsc check --backend=dafny packages/sdp-types/src/idempotency.ts

# Verify the proof file alone:
PATH=<dafny-dir>:$PATH dafny verify packages/sdp-types/src/idempotency.dfy \
  --verification-time-limit:30

# Behavior tests:
pnpm --filter @sdp/api test
```

`packages/sdp-types/src/idempotency.dfy.gen` is generated — never edit it; edit
the annotations in the `.ts` and the additions in `.dfy`, then re-run `lsc
check`. After any edit to the `.ts`, run `lsc regen --backend=dafny` before
`check` so the generated file matches. `LemmaScript-files.txt` at the repo root
lists the verification targets.

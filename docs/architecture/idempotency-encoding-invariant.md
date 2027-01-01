# The idempotency-encoding injectivity invariant

`deriveProviderRequestId` (`apps/sdp-api/src/lib/idempotency.ts`) derives the
provider request id and, through `deriveIdempotencyRecordKey`
(`apps/sdp-api/src/middleware/idempotency.ts`), the idempotency record key from
a scope plus a caller key. Two distinct `(scope, key)` tuples must never derive
the same value: a credential-scoped record key must never match across
credentials, and a payout run's key (`transfer_batch_run`) must never land on
another run's row.

The property that rules out such collisions is **injectivity of the
length-prefixed scope-part encoding**: joining the parts as `<length>:<part>`
fields with `|` separators cannot produce the same material for two different
part lists. The derivation docstrings have long claimed this ("no combination
of parts can be rearranged into another"); this change isolates the encoding
into a pure module and makes the claim a verified theorem rather than a
comment.

## What is verified, and how

The module `apps/sdp-api/src/lib/length-prefix.ts` holds `encodeLengthPrefixed`
and its total counterpart `decodeLengthPrefixed`. The formal contract is the
encoder's postcondition

```
ensures decodeLengthPrefixed(\result) === parts
```

which states that every encoding decodes back to exactly the parts it was built
from — the round-trip property that implies injectivity (two part lists with
one encoding would decode to both, which the round trip forbids). LemmaScript
generates Dafny from the module (`length-prefix.dfy.gen`); the proof lives as
additions in `length-prefix.dfy` and is checked against that generated base.
`deriveProviderRequestId` now builds its hash material through the verified
encoder; `length-prefix.test.ts` pins the encoder byte-identical to the inline
`.map(...).join("|")` expression it replaced, so stored keys are unaffected.

Re-run the proof with:

```
lsc check --backend=dafny apps/sdp-api/src/lib/length-prefix.ts
```

After editing the TypeScript, run `lsc regen` and keep the `.dfy` diff
additions-only (never edit `.dfy.gen` or the generated function bodies).

## What is proven vs. tested

Proven (Dafny, all inputs, no `assume`): the round-trip/injectivity contract
above, the decoder's totality, and the helper facts about digit runs and digit
parsing (`digitRun`, `parseDigits` bounds) the round trip rests on.

Tested but not proven: that `deriveProviderRequestId`'s SHA-256 digest (and the
version-4-shaped encoding of it) preserves distinctness for distinct material —
unit tests spot-check the derivation, including for the scope pairs a bare join
would conflate.

## Trust assumptions outside the model

- **SHA-256 collision resistance.** Distinct material is assumed to hash
  differently. That is SHA-256's standard security claim and is outside any
  tractable formal model here.
- **JavaScript string semantics.** Dafny reasons over sequences of Unicode
  scalar values; JavaScript strings are UTF-16 code units. The runtime behavior
  of `.length` and `.slice` (code units) matches the verified model for the
  BMP and is exercised by the round-trip tests on astral characters (emoji);
  the encoder/decoder pair is consistent under either reading because both
  sides use the same operations.

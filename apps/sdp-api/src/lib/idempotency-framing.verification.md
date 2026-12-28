# Formally verified: the provider request id framing is injective

`lsc check --backend=dafny apps/sdp-api/src/lib/idempotency-framing.ts`

## The invariant

**No two distinct part lists ever frame to the same string.**
`frameLengthPrefixedParts` (in `idempotency-framing.ts`) combines a scope's
parts and a caller key into the material that `deriveProviderRequestId`
(`lib/idempotency.ts`) hashes into a provider request id and a credential-bound
record key (ADR 0009). The invariant is stated twice in the proof file:

- `FramingRoundTrip`: reading the frame of any part list back with
  `parseLengthPrefixedParts` returns exactly that list. Since the decoder is a
  function, this makes the framing injective: `frame(a) == frame(b)` implies
  `a == b`.
- `FramingInjective`: that injectivity, stated directly.

## Why it matters

The derived id is what a custody provider dedupes a money movement on, and the
record key is what a payout run is recovered by. A framing collision between
two distinct part lists — a payment run and a custody wallet create, two
credentials, two projects — would give them the same id or row key, so one
movement could dedupe into another and pay nobody, or one credential's key
could reach another's recovery row. The length prefixes are what prevent this:
a part's length is spelled out, so no combination of parts can be rearranged
into another (without them, `["a|1", "x"]` and `["a", "1|x"]` would both join
to `a|1|x`; framed, they are `3:a|1|1:x` and `1:a|3:1|x`). The code commented
this claim since ADR 0009; nothing checked it until now.

## What is proven, what is tested

Proven with [LemmaScript](https://github.com/midspiral/LemmaScript) 0.6.25 +
Dafny 4.11 (`37` verification goals, 0 errors), on the actual shipping
functions — `frameLengthPrefixedParts` is the function
`deriveProviderRequestId` calls, not a copy:

- the round-trip/injectivity invariant above, for part lists of every length
  and content (over LemmaScript's `unicode-scalar` string model — see below);
- the decoder is total: `parseLengthPrefixedParts`, `parseFramedFrom`,
  `scanDigits` and `parseDigits` terminate on every input and never index or
  slice out of bounds, for any `string` and any in-range position.

Tested (`idempotency-framing.test.ts`, vitest): spot checks of the framing
output, the round trip on representative scopes, and refusal of malformed
material. Tests sample inputs; the proof covers them all. Runtime tests
cannot exhaust `string`, which is exactly why the invariant is proven.

## How to re-run

    npm install -g lemmascript@latest   # toolchain; Dafny >= 4 must be on PATH
    lsc check --backend=dafny apps/sdp-api/src/lib/idempotency-framing.ts

`lsc check` regenerates `idempotency-framing.dfy.gen` from the TypeScript,
checks that `idempotency-framing.dfy` differs from it by **additions only**
(the proof additions: ghost model `FramedPart`/`FramedParts`, the digit and
scan lemmas, `ParseFramedAtBoundary`, `FramingRoundTrip`,
`FramingInjective`), and runs `dafny verify`. After editing the TypeScript,
use `lsc regen --backend=dafny <file>` to merge — never delete the `.dfy`
(it holds the proof) and never edit `.dfy.gen`.

## Modeling assumptions

- Strings are modeled as Unicode scalar sequences (LemmaScript's default
  `unicode-scalar` semantics), and integers as unbounded. The invariant's
  structure only relates encoder and decoder positions through the same
  `.length`/`slice`/`charCodeAt` operations, which the model represents
  consistently; the runtime's UTF-16 counts and IEEE digits agree with it on
  every value the decoder accepts. The hash itself (`createHash("sha256")`)
  is outside the model: the theorem is collision-freedom of the framing, the
  input to the hash, and then rests on SHA-256 for the final ids — a
  cryptographic, not logical, assumption.
- The framing's `//@ ensures` (round trip) is discharged by the
  `frameLengthPrefixedParts_ensures` proof obligation; no `//@ assume` was
  used anywhere in the proof.

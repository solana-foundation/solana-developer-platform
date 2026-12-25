# Formally verified: the Token-2022 transfer-fee quote

`apps/sdp-api/src/services/payments/transfer-fee-math.ts` carries the pure
Token-2022 fee arithmetic that every payment quote for a fee-charging mint
goes through: `calculateTransferFee` (what the mint withholds from a gross
transfer) and `calculatePreFeeAmount` (the gross whose transfer leaves a
requested `net`). The file is annotated with LemmaScript specifications and
verified with the Dafny backend. This page names the invariant, states
exactly what is proven and what is only tested, and shows how to re-run the
proof.

## The invariant

For every fee schedule with a valid rate — `0 <= transferFeeBasisPoints <= 10000`,
`0 <= maximumFee`, the shape Token-2022's `SetTransferFee` enforces on chain —
and every `net >= 0`:

1. **Bounds** (`calculateTransferFee`): the withheld fee is always within
   `0 <= fee <= amount` and never above the schedule's `maximumFee`. The fee
   never exceeds the transfer it is withheld from.
2. **Round trip** (`calculatePreFeeAmount`): the computed gross delivers
   exactly the requested net —
   `net + calculateTransferFee(schedule, gross) === gross`.
   This is the accounting guarantee behind every `TransferFeeQuote`: the
   payer's gross minus the mint's fee equals what the recipient asked for.
   `quoteTransferFeeFor` re-checks it at runtime and aborts with
   `internalError` ("Transfer fee inverse did not round-trip") if it ever
   failed; for valid schedules the proof shows that abort is unreachable.
3. **Minimality** (`calculatePreFeeAmount`, for `net >= 1`): no smaller
   non-negative gross delivers `net` — the payer is never asked for more
   than the least amount that works:
   `g - calculateTransferFee(schedule, g) < net` for every `0 <= g < gross`.

## What was proven

LemmaScript 0.6.24, Dafny backend (Dafny 4.11.0 / Boogie / Z3):

- `lsc check --backend=dafny transfer-fee-math.ts` reports **12 verified,
  0 errors**: both functions, the bounds contract checked directly on
  `calculateTransferFee` (`//@ inline-ensures`), and the companion lemma
  `calculatePreFeeAmount_ensures` carrying the round-trip and minimality
  postconditions, plus four helper lemmas
  (`JSTruncDivNonNegative`, `MulMonotone`, `CeilDivBounds`,
  `RateFeeIdentity`).
- The proof is closed with no `//@ assume` anywhere; the generated
  `.dfy.gen` and the proof `.dfy` differ by additions only (helper lemmas
  and `assert`s), which `lsc check` re-checks on every run.
- JS `bigint` division is modeled exactly: the generator emits `JSTruncDiv`
  for `/`, and `JSTruncDivNonNegative` proves it agrees with Dafny's
  Euclidean division on the non-negative domain all this code lives in.
  The remaining proof content is integer arithmetic over
  `(net * 10000 + d - 1) / d` with `d = 10000 - bps` (ceil facts), the
  ceil-rate identity `(x * bps + 9999) / 10000 == x - (x * d) / 10000`, and
  monotonicity of multiplication by a shared non-negative factor.

Trust boundary: the proof takes the schedule's shape (`0 <= bps <= 10000`,
`0 <= maximumFee`) as preconditions. Schedules only enter through
`transferFeeScheduleOf` on a decoded mint, where Token-2022's program
already enforces both. The u64 fit check (`gross > MAX_TOKEN_BASE_UNITS`)
and the AppError plumbing around the quote stay in `transfer-fee.ts`,
outside the verified model; the verified core is the arithmetic.

## What is only tested

- `transfer-fee.test.ts` samples the round trip over a fixed grid
  (8 schedules x 7 nets) plus examples of the cap and rounding. A grid
  cannot show the invariant holds for every schedule and every net.
- Before writing the proof, the invariant was checked empirically
  (exhaustively over all 10001 rates x small caps x `net <= 40`, plus
  20000 randomized large-rate/amount trials). That is testing, not proof;
  the proof above replaces it.

## The honest counterexample: minimality at `net = 0`

Minimality as stated above is **false** without the `net >= 1` guard. At a
100% rate (`transferFeeBasisPoints === 10000`) with `maximumFee = m > 0`,
`calculatePreFeeAmount` returns `net + maximumFee` — for `net === 0` that is
`m`, but every smaller `g < m` also delivers 0 (the fee takes the whole
transfer, `g - fee(g) === 0`). Exhaustive search over all 10001 rates x
small caps x `net <= 40` found exactly this corner and nothing else: six
counterexamples, all `net === 0` at a 100% rate. The postcondition therefore
carries the `net >= 1` guard rather than hiding the case, and this page
records it: at a 100% fee the quote for a zero-value payment is not the
least gross that delivers 0. The round-trip invariant (2) has no such
exception and is proven for every `net >= 0`.

## Re-running the proof

```sh
npm install -g lemmascript@latest   # the lsc CLI (Dafny backend)
# Dafny >= 4.x with its z3 on PATH
lsc check --backend=dafny apps/sdp-api/src/services/payments/transfer-fee-math.ts
```

`lsc check` regenerates `transfer-fee-math.dfy.gen` from the TypeScript,
checks that the hand-written proof in `transfer-fee-math.dfy` differs from
it by additions only, and runs `dafny verify`. Both `.dfy` files are
committed; never edit `.dfy.gen` by hand and never delete the `.dfy` (that
is the proof). After changing the TypeScript, run
`lsc regen --backend=dafny transfer-fee-math.ts` (it three-way-merges the
proof), never regenerate the `.dfy` from scratch.

`LemmaScript-files.txt` at the repo root lists the file, so a bare
`lsc check` (no arguments) verifies exactly this set, matching the
toolchain's CI convention.

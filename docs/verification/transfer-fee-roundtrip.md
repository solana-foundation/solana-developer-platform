# Verified invariant: the Token-2022 transfer-fee round trip

The payment flow quotes what a payer must send so a recipient receives exactly a
requested `net` amount of a Token-2022 mint that withholds a transfer fee. The
invariant, on the pure arithmetic in
[`apps/sdp-api/src/services/payments/transfer-fee-math.ts`](../../apps/sdp-api/src/services/payments/transfer-fee-math.ts):

> For every fee schedule with `0 <= transferFeeBasisPoints <= 10_000` and
> `0 <= maximumFee`, and every `net >= 0`, the gross amount `preFeeAmountForBps`
> returns delivers exactly `net` after the mint withholds `transferFeeForBps`
> from it: `gross - fee(gross) === net`.

This mirrors the contract of Solana's Rust `TransferFee::calculate_fee` /
`calculate_pre_fee_amount` pair. It is what makes a quoted payment atomic: the
payer is never overcharged, the recipient never receives less than requested,
and no dust is lost, whatever the rate, cap, or amount. The API asserts it at
runtime in `quoteTransferFeeFor` (an `internalError` if it ever fails); it is
now proven, not just asserted.

## What was proven, with what

The invariant is formally verified with
[LemmaScript](https://github.com/midspiral/LemmaScript) (the TypeScript
verification toolchain) against the Dafny backend. Every `//@ verify` contract
in `transfer-fee-math.ts` is machine-checked for **all** inputs satisfying the
`//@ requires`, not sampled:

- `transferFeeForBps` — `0 <= fee`, `fee <= maximumFee`, and `fee <= amount`
  (the fee never exceeds the cap or the amount transferred);
- `preFeeAmountForBps` — `gross >= net`, and the round trip
  `transferFeeForBps(bps, maximumFee, gross) === gross - net`.

The proof artifacts are `transfer-fee-math.dfy.gen` (generated merge base) and
`transfer-fee-math.dfy` (proof: helper lemmas anchoring the product-of-variables
arithmetic on Dafny's `Std.Arithmetic.Mul`, and the case analysis in
`RoundTripWhenRateSplits`). The `.dfy` differs from `.dfy.gen` by additions
only. The full pipeline is 11 Dafny verification targets / 105 assertions,
verified stable across repeated `--isolate-assertions` runs.

## Trust boundaries (what is NOT part of the proof)

- **The wrappers.** `transfer-fee.ts` supplies
  `BigInt(schedule.transferFeeBasisPoints)` and `schedule.maximumFee` to the
  verified functions. The number-to-bigint conversion is exact for the integers
  the chain stores in a `TransferFee` extension (a basis-point count and a u64
  maximum fee); the runtime guard in `quoteTransferFeeFor` is kept as a defense
  in depth for that glue and for callers' inputs.
- **The `//@ requires` are preconditions, not conclusions.** The theorem holds
  for `0 <= bps <= 10_000`, `maximumFee >= 0`, `net >= 0`. On chain these come
  from the `TransferFeeConfig` layout (a u16 basis points and a u64 maximum
  fee) and from amounts that `parseTokenAmount` keeps in u64 range; they are
  re-checked, not proven, here. Negative or out-of-range inputs are outside the
  model.
- **`number` is a mathematical integer in the model** (LemmaScript's mapping),
  not a binary64 double — consistent with how the chain encodes these fields.
- **`quoteTransferFeeFor`'s u64 range refusal** (`gross > MAX_TOKEN_BASE_UNITS`
  -> 400) is ordinary runtime logic, not part of the proven contract.

## Re-running the check

Prerequisites: Dafny >= 4.x (`/home/cutbow/toolchain/dafny` on dev boxes) on
PATH, and `lemmascript` (`lsc`) on PATH. Then, from the repo root:

```sh
lsc check --backend=dafny apps/sdp-api/src/services/payments/transfer-fee-math.ts
```

This regenerates `transfer-fee-math.dfy.gen` from the TypeScript, checks the
diff against `transfer-fee-math.dfy` is additions-only, and runs the prover.
After editing the TypeScript, run `lsc regen --backend=dafny` on the file
(never delete the `.dfy` — that drops the proof). To iterate on the proof:

```sh
export PATH=/home/cutbow/toolchain/dafny:$PATH
dafny verify --standard-libraries \
  apps/sdp-api/src/services/payments/transfer-fee-math.dfy
dafny verify --isolate-assertions --standard-libraries \
  apps/sdp-api/src/services/payments/transfer-fee-math.dfy   # per-assertion view
```

`LemmaScript-files.txt` at the repo root lists the verified file for batch
runs (`lsc check --backend=dafny` with no argument) and for CI.

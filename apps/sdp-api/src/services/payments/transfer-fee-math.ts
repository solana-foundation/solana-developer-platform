/**
 * The Token-2022 transfer-fee arithmetic behind `transfer-fee.ts`, isolated for formal
 * verification: every value is a bigint base-unit amount or fee parameter, with no I/O, no
 * token-program types and no clock. The functions mirror Solana's Rust
 * `TransferFee::calculate_fee` and `TransferFee::calculate_pre_fee_amount` exactly; the
 * wrappers in `transfer-fee.ts` supply the schedule's fields and nothing else.
 *
 * Verified invariant (`lsc check --backend=dafny transfer-fee-math.ts`, see
 * docs/verification/transfer-fee-roundtrip.md): for every schedule with
 * `0 <= bps <= ONE_IN_BASIS_POINTS` and `0 <= maximumFee`, and every `net >= 0`, the gross
 * amount `preFeeAmountForBps` returns delivers exactly `net` after the mint withholds
 * `transferFeeForBps` from it — `gross - fee(gross) === net`, the round trip
 * `quoteTransferFeeFor` asserts at runtime.
 */

export const ONE_IN_BASIS_POINTS = 10_000n;

/**
 * The fee Token-2022 withholds from a transfer of `amount` at `bps` basis points, capped at
 * `maximumFee`, as `TransferFee::calculate_fee` computes it: the basis points rounded up.
 */
//@ pure
//@ verify
//@ requires 0 <= bps && bps <= ONE_IN_BASIS_POINTS
//@ requires 0 <= maximumFee
//@ requires 0 <= amount
//@ inline-ensures
//@ ensures 0 <= \result
//@ ensures \result <= maximumFee
//@ ensures \result <= amount
export function transferFeeForBps(bps: bigint, maximumFee: bigint, amount: bigint): bigint {
  if (bps === 0n || amount === 0n) return 0n;
  const raw = (amount * bps + ONE_IN_BASIS_POINTS - 1n) / ONE_IN_BASIS_POINTS;
  if (raw > maximumFee) return maximumFee;
  return raw;
}

/**
 * The gross amount whose transfer leaves `net` after the fee, as
 * `TransferFee::calculate_pre_fee_amount` computes it. The second postcondition is the
 * round trip: the fee withheld from the returned gross is exactly `gross - net`, so a
 * transfer of the returned gross credits the recipient exactly `net`.
 */
//@ pure
//@ verify
//@ requires 0 <= bps && bps <= ONE_IN_BASIS_POINTS
//@ requires 0 <= maximumFee
//@ requires 0 <= net
//@ inline-ensures
//@ ensures \result >= net
//@ ensures transferFeeForBps(bps, maximumFee, \result) === \result - net
export function preFeeAmountForBps(bps: bigint, maximumFee: bigint, net: bigint): bigint {
  if (bps === 0n) return net;
  if (bps === ONE_IN_BASIS_POINTS) return net + maximumFee;
  if (net === 0n) return 0n;
  const numerator = net * ONE_IN_BASIS_POINTS;
  const denominator = ONE_IN_BASIS_POINTS - bps;
  const rawPreFee = (numerator + denominator - 1n) / denominator;
  return rawPreFee - net >= maximumFee ? net + maximumFee : rawPreFee;
}

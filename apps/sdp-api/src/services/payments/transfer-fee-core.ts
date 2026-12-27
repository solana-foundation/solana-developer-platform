/**
 * The pure Token-2022 transfer-fee math, isolated for formal verification with
 * LemmaScript (`lsc check --backend=dafny transfer-fee-core.ts`).
 *
 * The invariant proven here — `calculatePreFeeAmount` is a true inverse of
 * `calculateTransferFee`: for every in-range schedule and every non-negative
 * `net`, the quoted gross delivers exactly `net` after the mint withholds the
 * fee (`calculateTransferFee(schedule, gross) === gross - net`, with
 * `gross >= net` and `fee <= maximumFee`) — is the property the runtime
 * round-trip check in `quoteTransferFeeFor` guards. The proof artifacts
 * (`transfer-fee-core.dfy`, regenerated `transfer-fee-core.dfy.gen`) carry the
 * Dafny encoding: proof additions live only in the `.dfy`, additions-only
 * against the `.dfy.gen` merge base. See
 * `docs/testing/transfer-fee-round-trip.md`.
 *
 * Keep this module dependency-free and pure: it is verified as a standalone
 * file, so nothing here may import, await, read state, or throw.
 */

export const ONE_IN_BASIS_POINTS = 10_000n;

/** The fee terms the math reads, structurally a Token-2022 `TransferFee`. */
export interface TransferFeeTerms {
  readonly maximumFee: bigint;
  readonly transferFeeBasisPoints: number;
}

/**
 * The fee Token-2022 withholds from a transfer of `amount`, as `TransferFee::calculate_fee`
 * computes it: the basis points rounded up, capped at the maximum fee.
 */
//@ pure
//@ inline-ensures
//@ verify
//@ requires schedule.transferFeeBasisPoints >= 0 && schedule.transferFeeBasisPoints <= 10000
//@ requires schedule.maximumFee >= 0
//@ requires amount >= 0
//@ ensures 0 <= \result
//@ ensures \result <= amount
//@ ensures \result <= schedule.maximumFee
export function calculateTransferFee(schedule: TransferFeeTerms, amount: bigint): bigint {
  const bps = BigInt(schedule.transferFeeBasisPoints);
  if (bps === 0n || amount === 0n) return 0n;
  const raw = (amount * bps + ONE_IN_BASIS_POINTS - 1n) / ONE_IN_BASIS_POINTS;
  if (raw > schedule.maximumFee) return schedule.maximumFee;
  return raw;
}

/**
 * The gross amount whose transfer leaves `net` after the fee, as
 * `TransferFee::calculate_pre_fee_amount` computes it.
 */
//@ verify
//@ requires schedule.transferFeeBasisPoints >= 0 && schedule.transferFeeBasisPoints <= 10000
//@ requires schedule.maximumFee >= 0
//@ requires net >= 0
//@ ensures \result >= net
//@ ensures calculateTransferFee(schedule, \result) == \result - net
export function calculatePreFeeAmount(schedule: TransferFeeTerms, net: bigint): bigint {
  const bps = BigInt(schedule.transferFeeBasisPoints);
  if (bps === 0n) return net;
  if (bps === ONE_IN_BASIS_POINTS) return net + schedule.maximumFee;
  if (net === 0n) return 0n;
  const numerator = net * ONE_IN_BASIS_POINTS;
  const denominator = ONE_IN_BASIS_POINTS - bps;
  const rawPreFee = (numerator + denominator - 1n) / denominator;
  if (rawPreFee - net >= schedule.maximumFee) return net + schedule.maximumFee;
  return rawPreFee;
}

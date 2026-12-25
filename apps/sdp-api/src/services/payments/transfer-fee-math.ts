import type { TransferFee } from "./transfer-fee-schedule";

/**
 * Pure Token-2022 transfer-fee arithmetic, isolated from the RPC, caching and
 * error handling of `./transfer-fee` so it can be formally verified. The
 * function bodies are unchanged from their previous home in
 * `./transfer-fee`; this file only adds the `//@ ` specification annotations
 * and the proof artifacts (`transfer-fee-math.dfy`, generated from
 * `transfer-fee-math.dfy.gen`).
 *
 * The verified invariant (see `docs/verification/transfer-fee-math.md`):
 * for every schedule with a valid rate (`0`–`10000` basis points) and every
 * `net >= 0`, the pre-fee amount this module computes delivers exactly `net`
 * after the fee `calculateTransferFee` withholds — the round trip
 * `quoteTransferFeeFor` re-checks at runtime — and, for `net >= 1`, no
 * smaller amount delivers `net`, so the payer is never asked for more than
 * the least gross that works.
 *
 * Re-run the proof with `lsc check --backend=dafny transfer-fee-math.ts`.
 */

const ONE_IN_BASIS_POINTS = 10_000n;

/**
 * The fee Token-2022 withholds from a transfer of `amount`, as `TransferFee::calculate_fee`
 * computes it: the basis points rounded up, capped at the maximum fee.
 */
//@ pure
//@ inline-ensures
export function calculateTransferFee(schedule: TransferFee, amount: bigint): bigint {
  //@ verify
  //@ requires schedule.transferFeeBasisPoints >= 0
  //@ requires schedule.transferFeeBasisPoints <= 10000
  //@ requires schedule.maximumFee >= 0
  //@ requires amount >= 0
  //@ ensures 0 <= \result && \result <= amount && \result <= schedule.maximumFee
  const bps = BigInt(schedule.transferFeeBasisPoints);
  if (bps === 0n || amount === 0n) return 0n;
  const raw = (amount * bps + ONE_IN_BASIS_POINTS - 1n) / ONE_IN_BASIS_POINTS;
  if (raw > schedule.maximumFee) return schedule.maximumFee;
  return raw;
}

/**
 * The gross amount whose transfer leaves `net` after the fee, as
 * `TransferFee::calculate_pre_fee_amount` computes it.
 *
 * The `ensures` clauses are the accounting invariant: the fee withheld from
 * the returned gross comes back to exactly `net` (the round trip), the gross
 * never falls short of `net`, and — for `net >= 1` — no smaller gross
 * delivers `net`. The `net === 0` case is exempt: at a 100% rate the returned
 * `net + maximumFee` is not the least amount that delivers 0 (any smaller
 * one also does, the fee taking the whole transfer). See
 * `docs/verification/transfer-fee-math.md`.
 */
//@ pure
export function calculatePreFeeAmount(schedule: TransferFee, net: bigint): bigint {
  //@ verify
  //@ requires schedule.transferFeeBasisPoints >= 0
  //@ requires schedule.transferFeeBasisPoints <= 10000
  //@ requires schedule.maximumFee >= 0
  //@ requires net >= 0
  //@ ensures \result >= net
  //@ ensures net + calculateTransferFee(schedule, \result) === \result
  //@ ensures net >= 1 ==> forall(g: bigint, g >= 0 && g < \result ==> g - calculateTransferFee(schedule, g) < net)
  const bps = BigInt(schedule.transferFeeBasisPoints);
  if (bps === 0n) return net;
  if (bps === ONE_IN_BASIS_POINTS) return net + schedule.maximumFee;
  if (net === 0n) return 0n;
  const numerator = net * ONE_IN_BASIS_POINTS;
  const denominator = ONE_IN_BASIS_POINTS - bps;
  const rawPreFee = (numerator + denominator - 1n) / denominator;
  return rawPreFee - net >= schedule.maximumFee ? net + schedule.maximumFee : rawPreFee;
}

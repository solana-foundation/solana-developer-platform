import type { Extension } from "@solana-program/token-2022";

/** One of a Token-2022 mint's two transfer fee schedules. */
export interface TransferFee {
  /** The first epoch this schedule applies in. */
  epoch: bigint;
  maximumFee: bigint;
  transferFeeBasisPoints: number;
}

/** A mint's `TransferFeeConfig`: the schedule before and from `newer.epoch`. */
export interface TransferFeeSchedule {
  older: TransferFee;
  newer: TransferFee;
}

/** The `TransferFeeConfig` among a decoded mint's extensions, or null when it has none. */
export function transferFeeScheduleOf(
  extensions: readonly Extension[] | null
): TransferFeeSchedule | null {
  const config = extensions?.find((extension) => extension.__kind === "TransferFeeConfig");
  if (config === undefined || config.__kind !== "TransferFeeConfig") return null;
  return { older: config.olderTransferFee, newer: config.newerTransferFee };
}

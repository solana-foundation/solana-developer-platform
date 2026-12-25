/**
 * Token-2022 transfer fees, as the mint charged them in a transaction's epoch. A `transferChecked`
 * on a fee mint names no fee, so a movement's spendable amount needs the mint's schedule when the
 * recipient's balance cannot tell it apart from another transfer into the same account. The
 * schedule is read here; the fee arithmetic lives in `transfer-fee-math.ts`, where it is formally
 * verified (see `docs/verification/transfer-fee-math.md`).
 */

// biome-ignore lint/style/noRestrictedImports: the epoch schedule is read through the Helius-first pool
import { createClusterHistoryRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import { SPL_TOKEN_PROGRAMS } from "@sdp/types/well-known-tokens";
import { address } from "@solana/kit";
import { z } from "zod";
import { AppError } from "@/lib/errors";
import { loadTransferFeeSchedule, transferFeeForEpoch } from "./transfer-fee";
import { calculateTransferFee } from "./transfer-fee-math";
import type { TransferFeeSchedule } from "./transfer-fee-schedule";

/**
 * The fee a transfer of `gross` base units paid, in base units; null when it cannot be known: the
 * mint's saved schedules no longer reach back to the transaction's epoch, or the mint is gone.
 */
export type TransferFee = (gross: bigint) => bigint | null;

const UNKNOWN_FEE: TransferFee = () => null;
const NO_FEE: TransferFee = () => 0n;

const integer = z
  .union([z.bigint(), z.number().int(), z.string().regex(/^\d+$/)])
  .transform(BigInt);

const epochScheduleSchema = z.object({
  slotsPerEpoch: integer,
  firstNormalEpoch: integer,
  firstNormalSlot: integer,
});

type EpochSchedule = z.infer<typeof epochScheduleSchema>;

/**
 * The cluster's epoch schedule never changes. Concurrent readers share one read in flight; a read
 * that fails is dropped, so the next reader tries again.
 */
const EPOCH_SCHEDULE_TTL_MS = 60 * 60_000;
const epochScheduleCache = new Map<
  string,
  { schedule: Promise<EpochSchedule>; expiresAtMs: number }
>();

/** Drop the cached epoch schedules, so a test reads the one it answers. */
export function clearEpochScheduleCacheForTests(): void {
  epochScheduleCache.clear();
}

function readEpochSchedule(): Promise<EpochSchedule> {
  const key = currentClusterScope().cluster;
  const cached = epochScheduleCache.get(key);
  if (cached !== undefined && cached.expiresAtMs > Date.now()) return cached.schedule;
  const schedule = createClusterHistoryRpc()
    .getEpochSchedule()
    .send()
    .then((read) => epochScheduleSchema.parse(read));
  const entry = { schedule, expiresAtMs: Date.now() + EPOCH_SCHEDULE_TTL_MS };
  epochScheduleCache.set(key, entry);
  schedule.catch(() => {
    if (epochScheduleCache.get(key) === entry) epochScheduleCache.delete(key);
  });
  return schedule;
}

/** The epoch of `slot`, warmup epochs included (32 slots, doubling, until the first normal one). */
export function epochOfSlot(slot: bigint, schedule: EpochSchedule): bigint {
  if (slot >= schedule.firstNormalSlot) {
    return schedule.firstNormalEpoch + (slot - schedule.firstNormalSlot) / schedule.slotsPerEpoch;
  }
  // Epoch n of the warmup starts at slot 32 * (2^n - 1).
  let epoch = 0n;
  while (32n * (2n ** (epoch + 1n) - 1n) <= slot) epoch++;
  return epoch;
}

/**
 * A transfer's fee under the schedule in force in `epoch`. A mint keeps only its two latest
 * schedules, so an epoch before the older one has no known fee.
 */
export function transferFeeAt(schedule: TransferFeeSchedule, epoch: bigint): TransferFee {
  if (epoch < schedule.older.epoch) return UNKNOWN_FEE;
  const fee = transferFeeForEpoch(schedule, epoch);
  return (gross) => calculateTransferFee(fee, gross);
}

/**
 * A mint's schedule (null for none), or undefined when no mint can be read at its address (closed,
 * or not a mint): its transfers' fees are then unknown, and a scan records them without an amount
 * instead of failing on them.
 *
 * @throws When the RPC read fails.
 */
async function readSchedule(mint: string): Promise<TransferFeeSchedule | null | undefined> {
  try {
    return await loadTransferFeeSchedule(address(mint), address(SPL_TOKEN_PROGRAMS["token-2022"]));
  } catch (error) {
    if (error instanceof AppError && error.code === "BAD_REQUEST") return undefined;
    throw error;
  }
}

function feeOf(schedule: TransferFeeSchedule | null | undefined, epoch: bigint): TransferFee {
  if (schedule === undefined) return UNKNOWN_FEE;
  if (schedule === null) return NO_FEE;
  return transferFeeAt(schedule, epoch);
}

/**
 * Each mint's fee as it applied at `slot`: none for a mint without transfer fees, unknown for one
 * that cannot be read. Reads each mint's schedule (cached) and the cluster's epoch schedule
 * (cached) only when there is a mint.
 *
 * @throws When an RPC read fails, or a transaction that names a mint has no slot.
 */
export async function readTransferFees(
  mints: readonly string[],
  slot: bigint | undefined
): Promise<Map<string, TransferFee>> {
  const fees = new Map<string, TransferFee>();
  if (mints.length === 0) return fees;
  if (slot === undefined) throw new Error("A transaction without a slot has no fee epoch");
  const [epochSchedule, ...schedules] = await Promise.all([
    readEpochSchedule(),
    ...mints.map((mint) => readSchedule(mint)),
  ]);
  const epoch = epochOfSlot(slot, epochSchedule);
  for (const [index, mint] of mints.entries()) fees.set(mint, feeOf(schedules[index], epoch));
  return fees;
}

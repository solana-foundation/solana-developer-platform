/**
 * Token-2022 transfer fees, as the mint charged them in a transaction's epoch. A `transferChecked`
 * on a fee mint names no fee, so a movement's spendable amount needs the mint's terms when the
 * recipient's balance cannot tell it apart from another transfer into the same account.
 */

// biome-ignore lint/style/noRestrictedImports: transfer-fee terms are read through the Helius-first pool
import { createClusterHistoryRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import { address } from "@solana/kit";
import { z } from "zod";

/**
 * The fee a transfer of `gross` base units paid, in base units; null when the mint's saved terms
 * no longer reach back to the transaction's epoch.
 */
export type TransferFee = (gross: bigint) => bigint | null;

const integer = z
  .union([z.bigint(), z.number().int(), z.string().regex(/^\d+$/)])
  .transform(BigInt);

const transferFeeSchema = z.object({
  epoch: integer,
  maximumFee: integer,
  transferFeeBasisPoints: integer,
});

/** A mint account as `getAccountInfo` serves it `jsonParsed`: null when no account is there. */
const mintAccountSchema = z.object({
  value: z
    .object({
      data: z.object({
        parsed: z.object({
          info: z.object({
            extensions: z
              .array(z.object({ extension: z.string(), state: z.unknown().optional() }))
              .optional(),
          }),
        }),
      }),
    })
    .nullable(),
});

const transferFeeConfigSchema = z.object({
  olderTransferFee: transferFeeSchema,
  newerTransferFee: transferFeeSchema,
});

type TransferFeeTerms = z.infer<typeof transferFeeConfigSchema> | null;

const epochScheduleSchema = z.object({
  slotsPerEpoch: integer,
  firstNormalEpoch: integer,
  firstNormalSlot: integer,
});

type EpochSchedule = z.infer<typeof epochScheduleSchema>;

/** Terms change rarely and name the epoch they apply from; a read that fails is never kept. */
const TERMS_TTL_MS = 10 * 60_000;
const SCHEDULE_TTL_MS = 60 * 60_000;
const termsCache = new Map<string, { terms: TransferFeeTerms; expiresAtMs: number }>();
const scheduleCache = new Map<string, { schedule: EpochSchedule; expiresAtMs: number }>();

/** Drop every cached schedule, so a test reads the terms it answers. */
export function clearTransferFeeCachesForTests(): void {
  termsCache.clear();
  scheduleCache.clear();
}

async function readTerms(mint: string): Promise<TransferFeeTerms> {
  const key = `${currentClusterScope().cluster} ${mint}`;
  const cached = termsCache.get(key);
  if (cached !== undefined && cached.expiresAtMs > Date.now()) return cached.terms;
  const account = mintAccountSchema.parse(
    await createClusterHistoryRpc()
      .getAccountInfo(address(mint), { encoding: "jsonParsed", commitment: "finalized" })
      .send()
  );
  if (account.value === null) throw new Error(`Mint ${mint} has no account`);
  const config = account.value.data.parsed.info.extensions?.find(
    (extension) => extension.extension === "transferFeeConfig"
  );
  const terms = config === undefined ? null : transferFeeConfigSchema.parse(config.state);
  termsCache.set(key, { terms, expiresAtMs: Date.now() + TERMS_TTL_MS });
  return terms;
}

async function readEpochSchedule(): Promise<EpochSchedule> {
  const key = currentClusterScope().cluster;
  const cached = scheduleCache.get(key);
  if (cached !== undefined && cached.expiresAtMs > Date.now()) return cached.schedule;
  const schedule = epochScheduleSchema.parse(
    await createClusterHistoryRpc().getEpochSchedule().send()
  );
  scheduleCache.set(key, { schedule, expiresAtMs: Date.now() + SCHEDULE_TTL_MS });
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
 * A transfer's fee under the terms in force in `epoch`: basis points rounded up, capped. A mint
 * keeps only its two latest schedules, so an epoch before the older one has no known fee.
 */
export function transferFeeAt(terms: NonNullable<TransferFeeTerms>, epoch: bigint): TransferFee {
  if (epoch < terms.olderTransferFee.epoch) return () => null;
  const fee =
    epoch >= terms.newerTransferFee.epoch ? terms.newerTransferFee : terms.olderTransferFee;
  return (gross) => {
    if (fee.transferFeeBasisPoints === 0n || gross === 0n) return 0n;
    const charged = (gross * fee.transferFeeBasisPoints + 9_999n) / 10_000n;
    // biome-ignore lint/complexity/useMathMinMax: bigint amounts; Math.min takes numbers only.
    return charged < fee.maximumFee ? charged : fee.maximumFee;
  };
}

/**
 * Each mint's fee as it applied at `slot`: none for a mint without transfer fees. Reads each
 * mint's terms (cached) and the cluster's epoch schedule (cached) only when there is a mint.
 *
 * @throws When a mint or the epoch schedule cannot be read.
 */
export async function readTransferFees(
  mints: readonly string[],
  slot: bigint | undefined
): Promise<Map<string, TransferFee>> {
  const fees = new Map<string, TransferFee>();
  if (mints.length === 0) return fees;
  if (slot === undefined) throw new Error("A transaction without a slot has no fee epoch");
  const [schedule, ...terms] = await Promise.all([
    readEpochSchedule(),
    ...mints.map((mint) => readTerms(mint)),
  ]);
  const epoch = epochOfSlot(slot, schedule);
  for (const [index, mint] of mints.entries()) {
    const mintTerms = terms[index];
    fees.set(mint, mintTerms == null ? () => 0n : transferFeeAt(mintTerms, epoch));
  }
  return fees;
}

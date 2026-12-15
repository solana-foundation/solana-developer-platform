import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import { assertValidAddress } from "@sdp/solana/address";
import { formatDecimalAmount, MAX_TOKEN_BASE_UNITS } from "@sdp/solana/amount";
import { SOL_MINT, SPL_TOKEN_PROGRAMS } from "@sdp/types/well-known-tokens";
import { type Account, type Address, fetchEncodedAccount, unwrapOption } from "@solana/kit";
import { decodeMint, type Mint } from "@solana-program/token-2022";
import { BoundedLruMap } from "@/lib/bounded-lru";
import { badRequest, internalError } from "@/lib/errors";
import { loadPaymentMint } from "@/services/payments/token-amount";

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

/**
 * What a payer sends so the recipient's balance rises by `net`: the gross transfer amount and the
 * fee the mint withholds from it, in base units. `fee` is zero for a mint without a fee in
 * effect, and then `gross` equals `net`.
 */
export interface TransferFeeQuote {
  net: bigint;
  gross: bigint;
  fee: bigint;
}

const ONE_IN_BASIS_POINTS = 10_000n;

/**
 * The fee Token-2022 withholds from a transfer of `amount`, as `TransferFee::calculate_fee`
 * computes it: the basis points rounded up, capped at the maximum fee.
 */
export function calculateTransferFee(schedule: TransferFee, amount: bigint): bigint {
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
function calculatePreFeeAmount(schedule: TransferFee, net: bigint): bigint {
  const bps = BigInt(schedule.transferFeeBasisPoints);
  if (bps === 0n) return net;
  if (bps === ONE_IN_BASIS_POINTS) return net + schedule.maximumFee;
  if (net === 0n) return 0n;
  const numerator = net * ONE_IN_BASIS_POINTS;
  const denominator = ONE_IN_BASIS_POINTS - bps;
  const rawPreFee = (numerator + denominator - 1n) / denominator;
  return rawPreFee - net >= schedule.maximumFee ? net + schedule.maximumFee : rawPreFee;
}

/** The schedule in effect in `epoch`, as `TransferFeeConfig::get_epoch_fee` picks it. */
export function transferFeeForEpoch(schedule: TransferFeeSchedule, epoch: bigint): TransferFee {
  return epoch >= schedule.newer.epoch ? schedule.newer : schedule.older;
}

/**
 * The gross transfer that delivers exactly `net` under one fee schedule.
 *
 * @throws AppError `BAD_REQUEST` when the gross amount does not fit in a u64.
 */
export function quoteTransferFeeFor(schedule: TransferFee, net: bigint): TransferFeeQuote {
  const gross = calculatePreFeeAmount(schedule, net);
  if (gross > MAX_TOKEN_BASE_UNITS) {
    throw badRequest("Payment amount plus the token's transfer fee exceeds the token's range");
  }
  const fee = calculateTransferFee(schedule, gross);
  if (gross - fee !== net) {
    throw internalError(`Transfer fee inverse did not round-trip for ${net}`);
  }
  return { net, gross, fee };
}

function isFeeFree(fee: TransferFee): boolean {
  return fee.transferFeeBasisPoints === 0 || fee.maximumFee === 0n;
}

/**
 * How long a mint's fee schedule is reused. Token-2022 starts a new schedule two epochs after it is
 * set (`SetTransferFee`), so a schedule read minutes ago still names every fee that can be in effect
 * now, and a stale read never misses one.
 */
const SCHEDULE_TTL_MS = 5 * 60_000;
const scheduleCache = new BoundedLruMap<
  string,
  { expiresAt: number; schedule: Promise<TransferFeeSchedule | null> }
>(256);

async function readTransferFeeSchedule(mint: Address): Promise<TransferFeeSchedule | null> {
  const account = await fetchEncodedAccount(createClusterRpc(), mint, { commitment: "confirmed" });
  if (!account.exists) throw badRequest("Token mint account does not exist");
  let decoded: Account<Mint>;
  try {
    decoded = decodeMint(account);
  } catch {
    throw badRequest("Token mint account data is invalid");
  }
  const config = unwrapOption(decoded.data.extensions)?.find(
    (extension) => extension.__kind === "TransferFeeConfig"
  );
  if (config === undefined || config.__kind !== "TransferFeeConfig") return null;
  return { older: config.olderTransferFee, newer: config.newerTransferFee };
}

/**
 * A Token-2022 mint's transfer fee schedule, or null when it has none; a legacy-token mint reads
 * nothing. Shared across requests for `SCHEDULE_TTL_MS`; a failed read is never kept.
 */
export function loadTransferFeeSchedule(
  mint: Address,
  tokenProgram: Address
): Promise<TransferFeeSchedule | null> {
  if (tokenProgram !== SPL_TOKEN_PROGRAMS["token-2022"]) return Promise.resolve(null);
  const key = `${currentClusterScope().cluster}:${mint}`;
  const now = Date.now();
  const cached = scheduleCache.get(key);
  if (cached !== undefined && cached.expiresAt > now) return cached.schedule;
  const schedule = readTransferFeeSchedule(mint).catch((error: unknown) => {
    if (scheduleCache.get(key)?.schedule === schedule) scheduleCache.delete(key);
    throw error;
  });
  scheduleCache.set(key, { expiresAt: now + SCHEDULE_TTL_MS, schedule });
  return schedule;
}

/**
 * What a payer sends so the recipient receives exactly `net` base units of `mint` now. Reads the
 * current epoch only when the mint's two fee schedules differ.
 *
 * @param mint - The payment's mint.
 * @param tokenProgram - The mint's token program.
 * @param net - What the recipient must receive, in base units.
 * @returns The gross amount and fee; a mint without a fee in effect quotes `gross === net`.
 * @throws AppError `BAD_REQUEST` when the mint cannot be read or the gross does not fit in a u64.
 */
export async function quoteTransferFee(
  mint: Address,
  tokenProgram: Address,
  net: bigint
): Promise<TransferFeeQuote> {
  const schedule = await loadTransferFeeSchedule(mint, tokenProgram);
  if (schedule === null || (isFeeFree(schedule.older) && isFeeFree(schedule.newer))) {
    return { net, gross: net, fee: 0n };
  }
  const sameFee =
    schedule.older.transferFeeBasisPoints === schedule.newer.transferFeeBasisPoints &&
    schedule.older.maximumFee === schedule.newer.maximumFee;
  if (sameFee) return quoteTransferFeeFor(schedule.newer, net);
  const { epoch } = await createClusterRpc().getEpochInfo({ commitment: "confirmed" }).send();
  return quoteTransferFeeFor(transferFeeForEpoch(schedule, epoch), net);
}

/**
 * A payment request's transfer as its payer sends it: for an SPL request, the mint's fee quote for
 * the requested amount and that fee and gross in the mint's decimals; nothing for SOL.
 *
 * @param request - The request's token and requested (net) amount.
 * @returns The quote, and the fee and gross as decimal strings, or all null for a SOL request.
 * @throws AppError `BAD_REQUEST` when the mint is refused or cannot be read.
 */
export async function quotePaymentRequestTransfer(request: {
  token: string;
  amount: string;
}): Promise<{
  transferFee: TransferFeeQuote | undefined;
  fee: string | null;
  gross: string | null;
}> {
  if (request.token === SOL_MINT) return { transferFee: undefined, fee: null, gross: null };
  const mintAddress = assertValidAddress(request.token, "token");
  const mint = await loadPaymentMint(mintAddress);
  const transferFee = await quoteTransferFee(
    mintAddress,
    mint.tokenProgram,
    mint.toBaseUnits(request.amount)
  );
  if (transferFee.fee === 0n) return { transferFee, fee: null, gross: null };
  return {
    transferFee,
    fee: formatDecimalAmount(transferFee.fee, mint.decimals),
    gross: formatDecimalAmount(transferFee.gross, mint.decimals),
  };
}

/** Drops cached fee schedules; for tests. */
export function resetTransferFeeScheduleCache(): void {
  scheduleCache.clear();
}

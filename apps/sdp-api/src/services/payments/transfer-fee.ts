import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import { assertValidAddress } from "@sdp/solana/address";
import { formatDecimalAmount, MAX_TOKEN_BASE_UNITS } from "@sdp/solana/amount";
import { SOL_MINT, SPL_TOKEN_PROGRAMS } from "@sdp/types/well-known-tokens";
import { type Account, type Address, fetchEncodedAccount, unwrapOption } from "@solana/kit";
import { decodeMint, type Mint } from "@solana-program/token-2022";
import { BoundedLruMap } from "@/lib/bounded-lru";
import { badRequest, internalError } from "@/lib/errors";
import { loadPaymentMint, type PaymentMintFacts } from "@/services/payments/token-amount";
import {
  type TransferFee,
  type TransferFeeSchedule,
  transferFeeScheduleOf,
} from "@/services/payments/transfer-fee-schedule";
import { preFeeAmountForBps, transferFeeForBps } from "./transfer-fee-math";

/**
 * What a payer sends so the recipient's balance rises by `net`: the gross transfer amount and the
 * fee the mint withholds from it, in base units. `fee` is zero for a mint without a fee in
 * effect, and then `gross` equals `net`.
 */
export interface TransferFeeQuote {
  net: bigint;
  gross: bigint;
  fee: bigint;
  /**
   * Whether the mint has a `TransferFeeConfig`, so the transfer states its fee
   * (`TransferCheckedWithFee`) even when it is zero: a fee that starts before the transfer lands
   * then fails it on chain instead of withholding part of `net`.
   */
  pinned: boolean;
}

/**
 * The fee Token-2022 withholds from a transfer of `amount`, as `TransferFee::calculate_fee`
 * computes it: the basis points rounded up, capped at the maximum fee. The arithmetic is
 * `transferFeeForBps` in `transfer-fee-math.ts`, where LemmaScript proves it never exceeds
 * the amount or the cap.
 */
export function calculateTransferFee(schedule: TransferFee, amount: bigint): bigint {
  return transferFeeForBps(BigInt(schedule.transferFeeBasisPoints), schedule.maximumFee, amount);
}

/**
 * The gross amount whose transfer leaves `net` after the fee, as
 * `TransferFee::calculate_pre_fee_amount` computes it. The arithmetic is `preFeeAmountForBps`
 * in `transfer-fee-math.ts`, where LemmaScript proves the fee round trip:
 * `gross - transferFeeForBps(bps, maximumFee, gross) === net` for every `net >= 0`.
 */
function calculatePreFeeAmount(schedule: TransferFee, net: bigint): bigint {
  return preFeeAmountForBps(BigInt(schedule.transferFeeBasisPoints), schedule.maximumFee, net);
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
  // Formally verified in transfer-fee-math.ts for every valid schedule and net >= 0; kept as
  // a runtime guard for the wrapper's unverified BigInt() conversion and callers' inputs.
  if (gross - fee !== net) {
    throw internalError(`Transfer fee inverse did not round-trip for ${net}`);
  }
  return { net, gross, fee, pinned: true };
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
  { expiresAtMs: number; schedule: Promise<TransferFeeSchedule | null> }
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
  return transferFeeScheduleOf(unwrapOption(decoded.data.extensions));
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
  if (cached !== undefined && cached.expiresAtMs > now) return cached.schedule;
  const schedule = readTransferFeeSchedule(mint).catch((error: unknown) => {
    if (scheduleCache.get(key)?.schedule === schedule) scheduleCache.delete(key);
    throw error;
  });
  scheduleCache.set(key, { expiresAtMs: now + SCHEDULE_TTL_MS, schedule });
  return schedule;
}

/**
 * What a payer sends so the recipient receives exactly `net` base units of `mint` now. Reads the
 * current epoch only when the mint's two fee schedules differ.
 *
 * @param mint - The payment's mint, its token program and, when read live, its fee schedule.
 * @param net - What the recipient must receive, in base units.
 * @returns The gross amount and fee; a mint without a fee in effect quotes `gross === net`.
 * @throws AppError `BAD_REQUEST` when the mint cannot be read or the gross does not fit in a u64.
 */
export async function quoteTransferFee(
  mint: Pick<PaymentMintFacts, "tokenProgram" | "transferFeeSchedule"> & { address: Address },
  net: bigint
): Promise<TransferFeeQuote> {
  // A mint read live already carries its schedule; only a catalogue mint reads it here.
  const schedule =
    mint.transferFeeSchedule !== undefined
      ? mint.transferFeeSchedule
      : await loadTransferFeeSchedule(mint.address, mint.tokenProgram);
  if (schedule === null) return { net, gross: net, fee: 0n, pinned: false };
  if (isFeeFree(schedule.older) && isFeeFree(schedule.newer)) {
    return { net, gross: net, fee: 0n, pinned: true };
  }
  const sameFee =
    schedule.older.transferFeeBasisPoints === schedule.newer.transferFeeBasisPoints &&
    schedule.older.maximumFee === schedule.newer.maximumFee;
  if (sameFee) return quoteTransferFeeFor(schedule.newer, net);
  const { epoch } = await createClusterRpc().getEpochInfo({ commitment: "confirmed" }).send();
  return quoteTransferFeeFor(transferFeeForEpoch(schedule, epoch), net);
}

/** A payment request's transfer terms: what the recipient receives and what the payer sends. */
export interface PaymentRequestTransferTerms {
  /** The SPL transfer's fee quote; undefined for SOL, which carries no transfer fee. */
  quote: TransferFeeQuote | undefined;
  /** What the payer's transfer debits, in base units: the quote's gross, or the SOL amount. */
  debit: bigint;
  decimals: number;
  /** The fee in UI units, or null when none is charged. */
  fee: string | null;
  /** What the payer sends in UI units: the requested amount plus `fee`. */
  payerAmount: string;
}

/**
 * A payment request's transfer as its payer sends it now.
 *
 * @param request - The request's token and requested (net) amount.
 * @returns The quote and its fee and payer total in the mint's decimals.
 * @throws AppError `BAD_REQUEST` when the mint is refused or cannot be read.
 */
export async function quotePaymentRequestTransfer(request: {
  token: string;
  amount: string;
}): Promise<PaymentRequestTransferTerms> {
  const mintAddress = assertValidAddress(request.token, "token");
  const mint = await loadPaymentMint(mintAddress);
  if (request.token === SOL_MINT) {
    const debit = mint.toBaseUnits(request.amount);
    return {
      quote: undefined,
      debit,
      decimals: mint.decimals,
      fee: null,
      // Formatted from base units, like an SPL total, so a stored spelling with leading zeros
      // never reaches the link's `debit`.
      payerAmount: formatDecimalAmount(debit, mint.decimals),
    };
  }
  const quote = await quoteTransferFee(
    { ...mint, address: mintAddress },
    mint.toBaseUnits(request.amount)
  );
  return {
    quote,
    debit: quote.gross,
    decimals: mint.decimals,
    fee: quote.fee === 0n ? null : formatDecimalAmount(quote.fee, mint.decimals),
    payerAmount: formatDecimalAmount(quote.gross, mint.decimals),
  };
}

/** Drops cached fee schedules; for tests. */
export function resetTransferFeeScheduleCache(): void {
  scheduleCache.clear();
}

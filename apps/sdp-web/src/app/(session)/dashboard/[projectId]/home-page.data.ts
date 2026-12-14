import { addDecimalAmounts, isDecimalString } from "@sdp/solana/amount";
import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import {
  isSuccessfulPaymentTransferStatus,
  PAYMENT_TRANSFER_STATUSES,
  type PaymentTransferSummary,
} from "@sdp/types/payments";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import {
  TOKEN_TRANSACTION_STATUSES,
  type TokenTransaction,
  type TokenTransactionListItem,
} from "@sdp/types/tokens";
import { z } from "zod";
import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";
import { parseErrorMessage } from "@/lib/api-error";
import type { SdpApiClient } from "@/lib/sdp-api";
import { readTransactionParam, toTitleCase } from "./activity-format-utils";
import { resolveTransferTokenLabel, resolveUsdUnitPrice } from "./payments/payments-overview.utils";
import type { FetchResult } from "./payments/payments-page.data";

type Translate = (key: MessageKey, values?: TranslationValues) => string;

const homeActivityExplorerRefSchema = z.object({
  kind: z.enum(["tx", "address"]),
  value: z.string(),
});

/** One recent-activity row: what the activity route builds and the browser parses back. */
export const homeActivityRowSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  type: z.string(),
  token: z.string(),
  // Raw mint behind `token`, when there is one. `token` is already resolved here,
  // but this builder only sees issued-token symbols, so a holding the organization
  // did not issue degrades to a shortened mint. Carrying the mint lets the client,
  // which has the symbols that came back with the balances, name it properly.
  tokenMint: z.string().nullable(),
  amount: z.string(),
  status: z.union([z.enum(PAYMENT_TRANSFER_STATUSES), z.enum(TOKEN_TRANSACTION_STATUSES)]),
  address: z.string(),
  explorer: homeActivityExplorerRefSchema.nullable(),
  sourceKind: z.enum(["payments", "issuance"]),
});

export type HomeActivityExplorerRef = z.infer<typeof homeActivityExplorerRefSchema>;
export type HomeActivityRow = z.infer<typeof homeActivityRowSchema>;

/**
 * Filters cached Home activity through the current module flags. The API route
 * applies the same gate, but this client-side seam prevents a persisted SWR
 * snapshot from briefly resurfacing Issuance rows after the flag is disabled.
 */
export function filterHomeActivityRowsByFlags(
  rows: readonly HomeActivityRow[],
  flags: { issuance: boolean }
): HomeActivityRow[] {
  return flags.issuance ? [...rows] : rows.filter((row) => row.sourceKind !== "issuance");
}

function resolveIssuanceAmount(transaction: TokenTransaction): string {
  const amount = readTransactionParam(transaction.params, "amount");
  if (amount === null) {
    return "—";
  }
  return String(amount);
}

function resolveIssuanceAddress(transaction: TokenTransaction): string {
  const destination = readTransactionParam(transaction.params, "destination");
  if (destination !== null) {
    return String(destination);
  }

  const source = readTransactionParam(transaction.params, "source");
  if (source !== null) {
    return String(source);
  }

  if (transaction.signature) {
    return transaction.signature;
  }

  return "—";
}

function resolvePaymentsType(transfer: PaymentTransferSummary, t: Translate): string {
  if (transfer.direction === "outbound") {
    return t("Shared.homeWorkspace.send");
  }

  if (transfer.direction === "inbound") {
    return t("Shared.homeWorkspace.receive");
  }

  return transfer.type ? toTitleCase(transfer.type) : t("Shared.homeWorkspace.transfer");
}

function resolvePaymentsAddress(transfer: PaymentTransferSummary): string {
  if (transfer.direction === "outbound") {
    return transfer.destination ?? "—";
  }

  if (transfer.direction === "inbound") {
    return transfer.source ?? "—";
  }

  return transfer.destination ?? transfer.source ?? "—";
}

// Prefer the counterparty address (what the row shows) and fall back to the tx signature so the
// row is still linkable before an address is known. Cluster is applied later, in the client.
function resolvePaymentsExplorer(transfer: PaymentTransferSummary): HomeActivityExplorerRef | null {
  const address = resolvePaymentsAddress(transfer);
  if (address !== "—") {
    return { kind: "address", value: address };
  }
  if (transfer.signature) {
    return { kind: "tx", value: transfer.signature };
  }
  return null;
}

function resolveIssuanceExplorer(transaction: TokenTransaction): HomeActivityExplorerRef | null {
  const destination = readTransactionParam(transaction.params, "destination");
  if (destination !== null) {
    return { kind: "address", value: String(destination) };
  }
  const source = readTransactionParam(transaction.params, "source");
  if (source !== null) {
    return { kind: "address", value: String(source) };
  }
  if (transaction.signature) {
    return { kind: "tx", value: transaction.signature };
  }
  return null;
}

export const todaysVolumeSchema = z.object({
  /** Successful transfers created since 00:00 UTC, among those the read saw. */
  transferCount: z.number().int().nonnegative(),
  /** What they moved, as exact decimal strings summed per mint: SOL and USDC do not add. */
  amountByMint: z.record(z.string(), z.string()),
  /** False when a counted transfer had no token or no readable amount, so the sums miss it. */
  complete: z.boolean(),
  /**
   * False when the read's window filled before it reached back to midnight UTC: earlier
   * transfers from today may sit past it, so the figures are a floor, not the day.
   */
  coversDay: z.boolean(),
});

export type TodaysVolume = z.infer<typeof todaysVolumeSchema>;

/**
 * Today's successful transfers and what they moved, per mint. Only a successful transfer moved
 * value: a pending one may still fail, and a failed, canceled or unpaid one moved nothing. Home
 * prices the amounts with the balance read it already has (`priceTodaysVolume`).
 *
 * @param transfers - The newest transfers, at most `windowSize` of them.
 * @param windowSize - How many the read asked for.
 */
export function computeTodaysVolume(
  transfers: PaymentTransferSummary[],
  windowSize: number
): TodaysVolume {
  const now = new Date();
  const startOfDayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const amountByMint: Record<string, string> = {};
  let transferCount = 0;
  let complete = true;
  // The window is the newest `windowSize` transfers. A short one, or one that reaches back past
  // midnight, holds every transfer from today; a full one that does not may have cut some off.
  let coversDay = transfers.length < windowSize;

  for (const transfer of transfers) {
    if (!transfer.createdAt) {
      continue;
    }

    const createdAtMs = parseStoredTimestamp(transfer.createdAt);
    if (!Number.isFinite(createdAtMs)) {
      continue;
    }
    if (createdAtMs < startOfDayMs) {
      coversDay = true;
      continue;
    }
    if (!isSuccessfulPaymentTransferStatus(transfer.status)) {
      continue;
    }

    transferCount += 1;
    const mint = transfer.token?.trim();
    const amount = transfer.amount?.trim();
    if (!mint || amount === undefined || !isDecimalString(amount)) {
      complete = false;
      continue;
    }

    const sum = amountByMint[mint];
    amountByMint[mint] = sum === undefined ? amount : addDecimalAmounts(sum, amount);
  }

  return { transferCount, amountByMint, complete, coversDay };
}

/**
 * Home's volume figure: dollars when every transfer today has a price, otherwise how many, at
 * least that when the read could not reach back to midnight. Nothing counted from a read that
 * may have missed the day is no figure at all.
 */
export type TodaysVolumeFigure =
  | { kind: "usd"; usd: number; atLeast: boolean }
  | { kind: "count"; count: number; atLeast: boolean }
  | { kind: "unknown" };

/**
 * Prices today's volume with the balances on screen, which carry the API's market price for
 * each mint held. A transfer in a token with no price makes a dollar sum wrong, not smaller, so
 * the day reads as a count instead.
 */
export function priceTodaysVolume(
  volume: TodaysVolume,
  balances: readonly CustodyWalletTokenBalance[]
): TodaysVolumeFigure {
  const atLeast = !volume.coversDay;
  if (atLeast && volume.transferCount === 0) {
    return { kind: "unknown" };
  }
  if (!volume.complete) {
    return { kind: "count", count: volume.transferCount, atLeast };
  }

  let usd = 0;
  for (const [mint, amount] of Object.entries(volume.amountByMint)) {
    const usdPrice = resolveUsdUnitPrice(mint, balances);
    if (usdPrice === null) {
      return { kind: "count", count: volume.transferCount, atLeast };
    }
    // A display figure, priced like the API's own `usdValue` (amount times a float market
    // price), so the dollars are a float; the token amounts summed above are exact.
    usd += Number(amount) * usdPrice;
  }

  return { kind: "usd", usd, atLeast };
}

export function buildHomeActivityRows(
  transfers: PaymentTransferSummary[],
  issuanceTransactions: TokenTransactionListItem[],
  t: Translate,
  /** Symbols for tokens this org issued, keyed by mint. The catalogue never knows them. */
  issuedTokenSymbolsByMint?: Readonly<Record<string, string>>
): HomeActivityRow[] {
  const paymentRows = transfers
    .filter(
      (transfer): transfer is PaymentTransferSummary & { createdAt: string } =>
        typeof transfer.createdAt === "string" && transfer.createdAt.length > 0
    )
    .map((transfer) => ({
      id: `payment-${transfer.id}`,
      createdAt: transfer.createdAt,
      type: resolvePaymentsType(transfer, t),
      // transfer.token is a mint address; without this the row renders the raw
      // base58 while the Transactions table shows the symbol for the same row.
      token: resolveTransferTokenLabel(transfer.token, issuedTokenSymbolsByMint) ?? "—",
      tokenMint: transfer.token?.trim() || null,
      amount: transfer.amount ?? "—",
      status: transfer.status,
      address: resolvePaymentsAddress(transfer),
      explorer: resolvePaymentsExplorer(transfer),
      sourceKind: "payments" as const,
    }));

  const issuanceRows = issuanceTransactions
    .filter(
      (
        entry
      ): entry is typeof entry & {
        transaction: TokenTransaction & { createdAt: string };
      } => typeof entry.transaction.createdAt === "string" && entry.transaction.createdAt.length > 0
    )
    .map(({ token, transaction }) => ({
      id: `issuance-${transaction.id}`,
      createdAt: transaction.createdAt,
      type: toTitleCase(transaction.type),
      token: token.symbol || token.name || "—",
      tokenMint: token.mintAddress?.trim() || null,
      amount: resolveIssuanceAmount(transaction),
      status: transaction.status,
      address: resolveIssuanceAddress(transaction),
      explorer: resolveIssuanceExplorer(transaction),
      sourceKind: "issuance" as const,
    }));

  return [...paymentRows, ...issuanceRows]
    .map((row) => {
      const createdAtMs = parseStoredTimestamp(row.createdAt);
      return { row, sortTime: Number.isFinite(createdAtMs) ? createdAtMs : -Infinity };
    })
    .sort((left, right) => {
      return left.sortTime === right.sortTime ? 0 : right.sortTime - left.sortTime;
    })
    .slice(0, 10)
    .map(({ row }) => row);
}

export async function fetchOrgIssuanceActivity(
  request: SdpApiClient["request"],
  t: Translate,
  pageSize = 20
): Promise<FetchResult<TokenTransactionListItem[]>> {
  try {
    const response = await request(
      `/v1/issuance/transactions?${new URLSearchParams({
        page: "1",
        pageSize: String(pageSize),
      }).toString()}`
    );
    if (!response.ok) {
      const body = await response.text();
      return {
        ok: false,
        status: response.status,
        error: parseErrorMessage(body),
      };
    }

    const json = (await response.json()) as { data?: TokenTransactionListItem[] };
    return { ok: true, data: json.data ?? [] };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : t("Shared.homeWorkspace.issuanceActivityUnavailable"),
    };
  }
}

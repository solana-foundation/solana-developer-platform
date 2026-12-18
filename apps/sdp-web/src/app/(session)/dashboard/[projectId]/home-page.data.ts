import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import {
  isDepositSyncUpdating,
  type UnifiedTransactionsSummaryResponse,
} from "@sdp/types/unified-transactions";
import { resolveUsdUnitPrice } from "./payments/payments-overview.utils";
import type { PaymentsIssuedTokenSymbol } from "./payments/payments-page.data";

/** Today's payments as the ledger totals them (`GET /v1/transactions/summary`). */
export interface TodaysVolume {
  /** Payments that succeeded since the viewer's midnight. */
  transferCount: number;
  /** What they moved, as exact decimal strings summed per mint: SOL and USDC do not add. */
  amountByMint: Record<string, string>;
  /** False when a counted payment had no disclosed amount, so the sums miss it. */
  complete: boolean;
  /**
   * False while SDP is still reading the project's wallets for deposits. The figures are then
   * provisional, not a floor: a deposit may still land in today, and one an SDP operation claims
   * late is dropped from the count.
   */
  coversDay: boolean;
}

/**
 * Home's volume from the ledger's summary of today. Only a succeeded payment moved value, and the
 * summary counts only those; the ledger holds SDP's payments and the deposits it recorded.
 */
export function todaysVolumeFromSummary(summary: UnifiedTransactionsSummaryResponse): TodaysVolume {
  return {
    transferCount: summary.transactionCount,
    amountByMint: Object.fromEntries(summary.totals.map((total) => [total.token, total.amount])),
    complete: summary.withoutAmountCount === 0,
    coversDay: !isDepositSyncUpdating(summary.depositSync),
  };
}

/**
 * Home's volume figure: dollars when every transfer today has a price, otherwise how many,
 * provisional while deposits are still being read. Nothing counted from a read that may have
 * missed the day is no figure at all.
 */
export type TodaysVolumeFigure =
  | { kind: "usd"; usd: number; provisional: boolean }
  | { kind: "count"; count: number; provisional: boolean }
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
  const provisional = !volume.coversDay;
  if (provisional && volume.transferCount === 0) {
    return { kind: "unknown" };
  }
  if (!volume.complete) {
    return { kind: "count", count: volume.transferCount, provisional };
  }

  let usd = 0;
  for (const [mint, amount] of Object.entries(volume.amountByMint)) {
    const usdPrice = resolveUsdUnitPrice(mint, balances);
    if (usdPrice === null) {
      return { kind: "count", count: volume.transferCount, provisional };
    }
    // A display figure, priced like the API's own `usdValue` (amount times a float market
    // price), so the dollars are a float; the token amounts summed above are exact.
    usd += Number(amount) * usdPrice;
  }

  return { kind: "usd", usd, provisional };
}

/**
 * The names Recent activity gives each mint: a held token's symbol from its balance, an Earn
 * receipt token's strategy name, and an issued token's own symbol over both. A balance whose
 * "symbol" is just its mint names nothing, so the table falls back to its own resolution.
 */
export function activityTokenNames(
  issuedTokensByMint: Record<string, PaymentsIssuedTokenSymbol>,
  balances: readonly CustodyWalletTokenBalance[],
  receiptTokens: ReadonlyMap<string, string>
): Record<string, PaymentsIssuedTokenSymbol> {
  const named = (mintAddress: string, symbol: string): PaymentsIssuedTokenSymbol => ({
    id: null,
    mintAddress,
    symbol,
    imageUrl: null,
  });
  return {
    ...Object.fromEntries(
      balances
        .filter((balance) => balance.token && balance.token !== balance.mint)
        .map((balance) => [balance.mint, named(balance.mint, balance.token)])
    ),
    ...Object.fromEntries([...receiptTokens].map(([mint, name]) => [mint, named(mint, name)])),
    ...issuedTokensByMint,
  };
}

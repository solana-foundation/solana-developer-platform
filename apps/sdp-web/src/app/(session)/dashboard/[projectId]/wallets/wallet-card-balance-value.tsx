"use client";

import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import { cn } from "@sdp/ui/cn";
import { useMemo } from "react";
import useSWR from "swr";
import { resolveTotalBalance } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
import { UnpricedHoldingsHint } from "@/app/(session)/dashboard/[projectId]/payments/unpriced-holdings-hint";
import { UsdTotal } from "@/components/usd-count-up";
import { useTranslations } from "@/i18n/provider";
import { marketQuotes, useWalletValuedBalances } from "@/lib/earn-receipt-tokens";
import { custodyQueryKeys } from "./custody-query-key";
import {
  BALANCE_REFRESH_INTERVAL_MS,
  fetchWalletBalance,
  fetchWalletBalances,
} from "./wallet-balances.data";

interface WalletCardBalanceValueProps {
  /** The provider's wallet id, which keys the balance reads. */
  walletId: string;
  /** The custody wallet's id (`cwlt_…`), which its Earn positions name. */
  custodyWalletId: string;
  /** The server's read; undefined when the page rendered without balances (a cold visit). */
  initialBalances: CustodyWalletTokenBalance[] | undefined;
  /** The edge the total lines up on; its hint goes on the other. */
  align: "left" | "right";
}

const NO_QUOTES: ReadonlyMap<string, number> = new Map();

/**
 * Every wallet's balances in one request, refreshed every 30 seconds. SWR shares the one read
 * between the cards and the Wallets page's refresh control, which calls `mutate` to re-read now;
 * an airdrop refreshes it through `custodyQueryKeys.isWalletLiveDataKey`.
 */
export function useWalletCardBalances(enabled = true) {
  return useSWR<Record<string, CustodyWalletTokenBalance[]>>(
    enabled ? custodyQueryKeys.walletCardBalances() : null,
    fetchWalletBalances,
    {
      revalidateOnFocus: true,
      refreshWhenHidden: false,
      refreshInterval: BALANCE_REFRESH_INTERVAL_MS,
      dedupingInterval: 5_000,
      keepPreviousData: true,
    }
  );
}

/**
 * Market prices from every wallet's balances, for a wallet page that must value its receipt
 * tokens as its card does. It reads only when `enabled` (the wallet holds something unpriced),
 * shares the cards' one read, and quotes nothing from a read that failed, never an old price.
 */
export function useCrossWalletQuotes(enabled: boolean): {
  quotes: ReadonlyMap<string, number>;
  pending: boolean;
} {
  const { data, error } = useWalletCardBalances(enabled);
  const quotes = useMemo(() => (error ? NO_QUOTES : marketQuotes(data)), [data, error]);
  return { quotes, pending: enabled && data === undefined && error === undefined };
}

interface WalletCardRead {
  /** This wallet's rows: the shared read's, else its own, else the server's. */
  read: CustodyWalletTokenBalance[];
  /** Market prices from the shared read, only when it succeeded. */
  quotes: ReadonlyMap<string, number>;
  /** Neither read is current: the rows shown are the last known. */
  stale: boolean;
  /** A cold visit with no read landed yet (and not both failed). */
  firstReadPending: boolean;
}

/**
 * A card's balance rows: the shared read of every wallet, falling back to the wallet's own read
 * when the shared one fails or leaves it out.
 */
function useWalletCardRead(
  walletId: string,
  initialBalances: CustodyWalletTokenBalance[] | undefined
): WalletCardRead {
  const { data: batchBalances, error: batchError } = useWalletCardBalances(Boolean(walletId));
  const batchRows = batchBalances?.[walletId];
  const batchFailed =
    Boolean(batchError) || (batchBalances !== undefined && batchRows === undefined);
  const { data: fallbackBalances, error: fallbackError } = useSWR<CustodyWalletTokenBalance[]>(
    batchFailed && walletId ? custodyQueryKeys.walletCardBalanceFallback({ walletId }) : null,
    () => fetchWalletBalance(walletId),
    {
      revalidateOnFocus: true,
      refreshWhenHidden: false,
      refreshInterval: BALANCE_REFRESH_INTERVAL_MS,
      dedupingInterval: 5_000,
      keepPreviousData: true,
    }
  );
  // Quotes from every wallet's rows, so a wallet that deposited all its USDC still values its
  // receipt tokens, and the cards add up to the Overview's total. Only from a batch read that
  // succeeded: SWR keeps a failed refresh's old data, whose prices are not this read's. A
  // read that left out only this wallet still prices the others.
  const quotes = useMemo(
    () => (batchError ? NO_QUOTES : marketQuotes(batchBalances)),
    [batchError, batchBalances]
  );
  const ownRows = batchFailed ? fallbackBalances : undefined;
  const landed = ownRows ?? batchRows;
  const bothFailed = batchFailed && Boolean(fallbackError);
  return {
    read: landed ?? initialBalances ?? [],
    quotes,
    stale: batchFailed && (fallbackBalances === undefined || Boolean(fallbackError)),
    // A cold visit renders without balances: hold the total until a first read lands (or both
    // reads fail), so it counts up once rather than mounting on a dash.
    firstReadPending:
      initialBalances === undefined &&
      landed === undefined &&
      fallbackBalances === undefined &&
      !bothFailed,
  };
}

/**
 * A wallet card's total, with its Earn receipt tokens valued as the wallet's own Overview values
 * them, so the cards add up to the Overview's total. It holds while that valuation reads, then
 * counts up whole, and says when it leaves a holding out, as after a refused Earn read.
 */
export function WalletCardBalanceValue({
  walletId,
  custodyWalletId,
  initialBalances,
  align,
}: WalletCardBalanceValueProps) {
  const t = useTranslations();
  const { read, quotes, stale, firstReadPending } = useWalletCardRead(walletId, initialBalances);
  const { balances, valuing } = useWalletValuedBalances(custodyWalletId, read, quotes);
  const pending = valuing || firstReadPending;

  return (
    <span
      className={cn("relative inline-block font-medium", stale ? "text-muted" : "text-primary")}
    >
      <UsdTotal
        value={resolveTotalBalance(balances)}
        pending={pending}
        pendingLabel={t("Shared.SharedComponents.loading")}
      />
      {stale ? <span className="sr-only"> {t("DashboardCustody.stale")}</span> : null}
      {pending ? null : (
        <UnpricedHoldingsHint
          balances={balances}
          // Out of the digits' way, and above the link that covers the whole card or row.
          className={cn(
            "absolute top-1/2 z-10 -translate-y-1/2",
            align === "left" ? "left-full ml-1.5" : "right-full mr-1.5"
          )}
        />
      )}
    </span>
  );
}

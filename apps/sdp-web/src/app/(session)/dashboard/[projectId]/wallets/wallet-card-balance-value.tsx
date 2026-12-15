"use client";

import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import { useMemo } from "react";
import useSWR from "swr";
import { resolveTotalBalance } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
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
  initialBalances: CustodyWalletTokenBalance[];
}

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
 * A wallet card's total, with its Earn receipt tokens valued as the wallet's own Overview values
 * them, so the cards add up to the Overview's total. It holds while that valuation reads, then
 * counts up whole.
 */
export function WalletCardBalanceValue({
  walletId,
  custodyWalletId,
  initialBalances,
}: WalletCardBalanceValueProps) {
  const t = useTranslations();
  const { data: batchBalances, error: batchError } = useWalletCardBalances(Boolean(walletId));
  const batchFailed =
    Boolean(batchError) || (batchBalances !== undefined && batchBalances[walletId] === undefined);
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

  const read = batchFailed
    ? (fallbackBalances ?? batchBalances?.[walletId] ?? initialBalances)
    : (batchBalances?.[walletId] ?? initialBalances);
  // Quotes from every wallet's rows, so a wallet that deposited all its USDC still values its
  // receipt tokens, and the cards add up to the Overview's total.
  const quotes = useMemo(() => marketQuotes(batchBalances), [batchBalances]);
  const { balances, valuing } = useWalletValuedBalances(custodyWalletId, read, quotes);
  const hasError = batchFailed && (fallbackBalances === undefined || Boolean(fallbackError));
  const totalBalance = resolveTotalBalance(balances);

  return (
    <span className={`font-medium ${hasError ? "text-muted" : "text-primary"}`}>
      <UsdTotal
        value={totalBalance}
        pending={valuing}
        pendingLabel={t("Shared.SharedComponents.loading")}
      />
      {hasError ? <span className="sr-only"> {t("DashboardCustody.stale")}</span> : null}
    </span>
  );
}

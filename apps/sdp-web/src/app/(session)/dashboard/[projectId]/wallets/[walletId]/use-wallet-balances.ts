"use client";

import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import { custodyQueryKeys } from "@/app/(session)/dashboard/[projectId]/wallets/custody-query-key";
import { fetchWalletBalance } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-balances.data";
import { type DashboardRead, useDashboardRead } from "@/lib/dashboard-read";
import { MONEY_REFRESH_MS } from "@/lib/dashboard-read-cadence";

/**
 * What the wallet holds, read by every part of its page through one key. It re-reads at the
 * cadence the activity beside it does, so a payment never shows in one without the other for
 * longer than a poll.
 */
export function useWalletBalances(walletId: string): DashboardRead<CustodyWalletTokenBalance[]> {
  return useDashboardRead(
    custodyQueryKeys.walletBalances({ walletId }),
    () => fetchWalletBalance(walletId),
    { refreshInterval: MONEY_REFRESH_MS, refreshWhenHidden: false }
  );
}

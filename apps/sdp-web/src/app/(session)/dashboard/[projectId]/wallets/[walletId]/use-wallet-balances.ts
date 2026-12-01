"use client";

import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import { custodyQueryKeys } from "@/app/(session)/dashboard/[projectId]/wallets/custody-query-key";
import { fetchWalletBalance } from "@/app/(session)/dashboard/[projectId]/wallets/wallet-balances.data";
import { type DashboardRead, useDashboardRead } from "@/lib/dashboard-read";

/**
 * How often an open wallet page re-reads what the wallet holds and what it did. The balance and
 * the activity beside it share this cadence, so a payment never shows in one without the other
 * for longer than a poll.
 */
export const WALLET_LIVE_REFRESH_MS = 20_000;

/** What the wallet holds, read by every part of its page through one key. */
export function useWalletBalances(walletId: string): DashboardRead<CustodyWalletTokenBalance[]> {
  return useDashboardRead(
    custodyQueryKeys.walletBalances({ walletId }),
    () => fetchWalletBalance(walletId),
    { refreshInterval: WALLET_LIVE_REFRESH_MS, refreshWhenHidden: false }
  );
}

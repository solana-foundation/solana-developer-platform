"use client";

import useSWR from "swr";
import { dashboardFetch } from "@/lib/dashboard-fetch";
import { type DashboardRead, useDashboardRead } from "@/lib/dashboard-read";
import { custodyQueryKeys } from "./custody-query-key";
import { type WalletListEntry, walletListResponseSchema } from "./wallet-list-schema";

async function fetchWallets(): Promise<WalletListEntry[]> {
  const result = await dashboardFetch<unknown>("/api/dashboard/wallets");
  if (!result.ok) throw new Error(result.error);
  return walletListResponseSchema.parse(result.data).data.wallets;
}

/**
 * The Project's wallets, read by the list and the playground through one key. No timer re-reads
 * it: focus does, and so does every wallet write (`custodyQueryKeys.isWalletInventoryKey`).
 */
export function useWallets(): DashboardRead<WalletListEntry[]> {
  return useDashboardRead(custodyQueryKeys.wallets(), fetchWallets, {});
}

/** The same read as {@link useWallets}, for a control that re-reads it and shows it running. */
export function useWalletsRevalidation() {
  const { isValidating, mutate } = useSWR(custodyQueryKeys.wallets(), fetchWallets, {
    keepPreviousData: false,
  });
  return { isValidating, revalidate: () => mutate() };
}

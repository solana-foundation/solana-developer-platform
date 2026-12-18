"use client";

import {
  isDepositSyncUpdating,
  type UnifiedTransactionsDepositSync,
} from "@sdp/types/unified-transactions";
import { useEffect, useState } from "react";
import type { Key, SWRConfiguration, SWRResponse } from "swr";
import { useCadencedSWR } from "@/lib/use-cadenced-swr";

/** A ledger read that may say how fresh its deposits are: a list page or a summary. */
interface DepositSyncRead {
  depositSync?: UnifiedTransactionsDepositSync;
}

/** How often a ledger read repeats while SDP is still reading the project's wallets for deposits. */
export const DEPOSIT_SYNC_POLL_MS = 4_000;
/** Below the poll, so the dashboard's 10 s dedupe does not swallow its reads. */
export const DEPOSIT_SYNC_DEDUPING_MS = 1_000;
/** How long a read watches one update before it falls back to a slower cadence. */
export const DEPOSIT_SYNC_WATCH_MS = 2 * 60_000;
/**
 * How often a read that does not otherwise poll repeats once a watch ends with deposits still
 * updating, so it never says "updating" for good.
 */
export const DEPOSIT_SYNC_SLOW_POLL_MS = 30_000;

/** Whether the read's deposits are still being read from the chain. */
export function isUpdatingDeposits(result: DepositSyncRead | undefined): boolean {
  return isDepositSyncUpdating(result?.depositSync);
}

/**
 * A ledger read that polls every `otherwiseMs`, and every `DEPOSIT_SYNC_POLL_MS` while its deposits
 * are updating, for at most `DEPOSIT_SYNC_WATCH_MS`. Past the watch an update still in progress
 * reads every `otherwiseMs`, or `DEPOSIT_SYNC_SLOW_POLL_MS` when that is 0, so the read learns
 * when it ends. Built on `useCadencedSWR`, so a page that re-renders faster than the cadence
 * (Home re-reads balances every 30 s) never restarts the timer; a timer ends the watch, so it
 * ends even when nothing re-renders.
 *
 * @param key - The SWR key; `null` reads nothing.
 * @param fetcher - Reads the page or summary.
 * @param otherwiseMs - The cadence while nothing is updating.
 * @param config - Every other SWR option; the dedupe window is set below the watch's poll.
 * @param watch - False for a read that leaves the watch to another (a later page, or Home's
 *   volume beside Recent activity): it keeps `otherwiseMs` throughout.
 * @returns The SWR response.
 */
export function useDepositSyncSWR<Data extends DepositSyncRead>(
  key: Key,
  fetcher: () => Promise<Data>,
  otherwiseMs: number,
  config: Omit<SWRConfiguration<Data, Error>, "refreshInterval" | "dedupingInterval"> = {},
  watch = true
): SWRResponse<Data, Error> {
  const [watchEnded, setWatchEnded] = useState(false);
  const response = useCadencedSWR(
    key,
    fetcher,
    (data) => {
      if (!watch || !isUpdatingDeposits(data)) return otherwiseMs;
      if (!watchEnded) return DEPOSIT_SYNC_POLL_MS;
      return otherwiseMs > 0 ? otherwiseMs : DEPOSIT_SYNC_SLOW_POLL_MS;
    },
    { ...config, dedupingInterval: DEPOSIT_SYNC_DEDUPING_MS }
  );
  const updating = watch && isUpdatingDeposits(response.data);
  // An update that ends clears the watch for the next one, during render (React's
  // previous-value pattern); only the timer that ends a watch lives in the effect.
  const [watchedUpdating, setWatchedUpdating] = useState(updating);
  if (updating !== watchedUpdating) {
    setWatchedUpdating(updating);
    if (!updating) setWatchEnded(false);
  }
  useEffect(() => {
    if (!updating) return;
    const timer = setTimeout(() => setWatchEnded(true), DEPOSIT_SYNC_WATCH_MS);
    return () => clearTimeout(timer);
  }, [updating]);
  return response;
}

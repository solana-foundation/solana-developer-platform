"use client";

import type { UnifiedTransactionsDepositSync } from "@sdp/types/unified-transactions";
import { useRef } from "react";

/** A ledger read that may say how fresh its deposits are: a list page or a summary. */
interface DepositSyncRead {
  depositSync?: UnifiedTransactionsDepositSync;
}

/** How often a ledger read repeats while SDP is still reading the project's wallets for deposits. */
export const DEPOSIT_SYNC_POLL_MS = 4_000;
/** Below the poll, so the dashboard's 10 s dedupe does not swallow its reads. */
export const DEPOSIT_SYNC_DEDUPING_MS = 1_000;
/** How long a read watches one update before it falls back to its usual cadence. */
export const DEPOSIT_SYNC_WATCH_MS = 2 * 60_000;

/** Whether the read's deposits are still being read from the chain. */
export function isUpdatingDeposits(result: DepositSyncRead | undefined): boolean {
  return result?.depositSync?.status === "updating";
}

/**
 * SWR's `refreshInterval` for a ledger read (a list page or a summary): a short poll while its deposits are updating,
 * for at most `DEPOSIT_SYNC_WATCH_MS`, else `otherwiseMs`. Pass the result inline each render,
 * `(data) => refresh(data)`: SWR hands it only data it fetched, so a read seeded by the server
 * passes its `seed`, which stands in until the first read lands.
 */
export function useDepositSyncRefresh(
  otherwiseMs: number,
  seed?: DepositSyncRead
): (latest: DepositSyncRead | undefined) => number {
  const watchingSince = useRef<number | null>(null);
  return (latest) => {
    if (!isUpdatingDeposits(latest ?? seed)) {
      watchingSince.current = null;
      return otherwiseMs;
    }
    const now = Date.now();
    watchingSince.current ??= now;
    return now - watchingSince.current < DEPOSIT_SYNC_WATCH_MS ? DEPOSIT_SYNC_POLL_MS : otherwiseMs;
  };
}

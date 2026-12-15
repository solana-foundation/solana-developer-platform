"use client";

import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import {
  DEPOSIT_SYNC_STATUSES,
  type UnifiedTransactionsSummaryResponse,
} from "@sdp/types/unified-transactions";
import useSWR, { unstable_serialize, useSWRConfig } from "swr";
import { z } from "zod";
import { dashboardRequest } from "@/lib/dashboard-fetch";
import { homeQueryKeys } from "./home-query-key";
import { resolveTotalBalance } from "./payments/payments-overview.utils";
import {
  DEPOSIT_SYNC_DEDUPING_MS,
  useDepositSyncRefresh,
} from "./payments/transactions/deposit-sync-watch";
import {
  BALANCE_REFRESH_INTERVAL_MS,
  custodyWalletTokenBalanceSchema,
} from "./wallets/wallet-balances.data";

const tokenTotalSchema = z.object({
  token: z.string(),
  amount: z.string(),
  transactionCount: z.number().int().nonnegative(),
});

const summaryResponseSchema = z.object({
  data: z.object({
    totals: z.array(tokenTotalSchema),
    transactionCount: z.number().int().nonnegative(),
    withoutAmountCount: z.number().int().nonnegative(),
    depositSync: z
      .object({ status: z.enum(DEPOSIT_SYNC_STATUSES), syncedAt: z.string().nullable() })
      .optional(),
  }),
}) satisfies z.ZodType<{ data: UnifiedTransactionsSummaryResponse }>;

/** Once a minute: payments land without the page asking, and focus re-reads on return. */
export const TODAYS_VOLUME_REFRESH_MS = 60_000;

/** The viewer's midnight today, as the instant the summary counts from. */
export function startOfViewersDay(now = new Date()): string {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  return midnight.toISOString();
}

/**
 * Today's payments, totalled by the ledger from the viewer's midnight. Parsed, not cast: a
 * malformed body is an error, never a $0.00 day. Each read takes midnight afresh, so a page left
 * open overnight starts the new day on its next read.
 */
export async function fetchTodaysVolume(
  options: { signal?: AbortSignal } = {}
): Promise<UnifiedTransactionsSummaryResponse> {
  const query = new URLSearchParams({ module: "payments", createdAtFrom: startOfViewersDay() });
  const response = await dashboardRequest(`/api/dashboard/payments/transactions/summary?${query}`, {
    method: "GET",
    cache: "no-store",
    signal: options.signal,
  });
  const body = summaryResponseSchema.safeParse(await response.json().catch(() => null));

  if (!response.ok || !body.success) {
    // No message: each section words its own failure, and the route's text is for its logs.
    throw new Error();
  }

  return body.data.data;
}

/**
 * Today's volume as Home reads it: once a minute, and every few seconds while deposits are still
 * being read, as Recent activity does. Pass `enabled: false` while the volume is not on screen,
 * and nothing is read or polled.
 */
export function useTodaysVolumeSummary(enabled: boolean) {
  const refresh = useDepositSyncRefresh(TODAYS_VOLUME_REFRESH_MS);
  return useSWR(enabled ? homeQueryKeys.volume() : null, () => fetchTodaysVolume(), {
    revalidateOnFocus: true,
    refreshInterval: (latest) => refresh(latest),
    dedupingInterval: DEPOSIT_SYNC_DEDUPING_MS,
  });
}

const homeAggregateSchema = z.object({
  walletCount: z.number(),
  balances: z.array(custodyWalletTokenBalanceSchema),
});

const homeBalancesResponseSchema = z.object({
  data: z.object({ aggregate: homeAggregateSchema }),
});

/** The Overview's balance column: what the server read, or the latest re-read. */
export interface HomeBalances {
  totalBalance: number | null;
  totalBalanceError: string | null;
  balances: CustodyWalletTokenBalance[];
  walletCount: number;
}

/** Every wallet's balances summed, as the aggregate route answers. */
type HomeAggregate = z.infer<typeof homeAggregateSchema>;

/** A re-read as SWR caches it: the last aggregate that landed, stale once a later read failed. */
const homeBalancesReadSchema = z.object({
  aggregate: homeAggregateSchema.nullable(),
  stale: z.boolean(),
});
type HomeBalancesRead = z.infer<typeof homeBalancesReadSchema>;
const NO_READ: HomeBalancesRead = { aggregate: null, stale: false };

/**
 * Every wallet's balances summed, as the Overview's server read gets them. Parsed, not cast: a
 * malformed body is an error, never a $0.00 balance.
 */
export async function fetchHomeBalances(
  options: { signal?: AbortSignal } = {}
): Promise<HomeAggregate> {
  const response = await dashboardRequest("/api/dashboard/wallets/aggregate", {
    method: "GET",
    cache: "no-store",
    signal: options.signal,
  });
  const body = homeBalancesResponseSchema.safeParse(await response.json().catch(() => null));

  if (!response.ok || !body.success) {
    throw new Error();
  }

  return body.data.data.aggregate;
}

/**
 * The Overview's balance, kept current while the page stays open: re-read every 30 s while the
 * tab is visible and on each return to it, the Wallets page's cadence. The page shows the
 * server's read until the first re-read lands, and keeps the last good read, marked `stale`, when
 * one fails.
 *
 * @param server - The page's server read.
 * @param readAtMs - When the server read it; `null` (no custody, or no wallet) reads nothing.
 */
export function useHomeBalances(
  server: HomeBalances,
  readAtMs: number | null
): HomeBalances & { stale: boolean } {
  // A failed read answers with the last read that landed for this key (or none), marked stale,
  // straight from SWR's cache, so SWR caches no error: an error would stop its interval reads, and
  // retries would each run on their own timer.
  const { cache } = useSWRConfig();
  const key = readAtMs === null ? null : homeQueryKeys.balances({ readAtMs });
  const { data } = useSWR(
    key,
    (current: NonNullable<typeof key>) =>
      fetchHomeBalances().then(
        (aggregate): HomeBalancesRead => ({ aggregate, stale: false }),
        (): HomeBalancesRead => {
          const cached = homeBalancesReadSchema.safeParse(
            cache.get(unstable_serialize(current))?.data
          );
          return { aggregate: cached.success ? cached.data.aggregate : null, stale: true };
        }
      ),
    {
      // The server just read it; the next read is the interval's or the tab's return. A new
      // server read (router.refresh) changes the key, which must not read at once either.
      revalidateOnMount: false,
      revalidateIfStale: false,
      fallbackData: NO_READ,
      // The dashboard keeps previous data across keys; a new server read must replace it.
      keepPreviousData: false,
      revalidateOnFocus: true,
      refreshWhenHidden: false,
      refreshInterval: BALANCE_REFRESH_INTERVAL_MS,
      dedupingInterval: 5_000,
    }
  );
  // No read has landed for this server read (a new one from router.refresh changes the key).
  if (!data.aggregate) return { ...server, stale: data.stale };
  return {
    totalBalance: resolveTotalBalance(data.aggregate.balances),
    totalBalanceError: null,
    balances: data.aggregate.balances,
    walletCount: data.aggregate.walletCount,
    stale: data.stale,
  };
}

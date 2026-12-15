"use client";

import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import useSWR, { unstable_serialize, useSWRConfig } from "swr";
import { z } from "zod";
import { dashboardRequest } from "@/lib/dashboard-fetch";
import { homeActivityRowSchema, todaysVolumeSchema } from "./home-page.data";
import { homeQueryKeys } from "./home-query-key";
import { resolveTotalBalance } from "./payments/payments-overview.utils";
import {
  BALANCE_REFRESH_INTERVAL_MS,
  custodyWalletTokenBalanceSchema,
} from "./wallets/wallet-balances.data";

const homeActivityResponseSchema = z.object({
  data: z.object({
    activityRows: z.array(homeActivityRowSchema),
    activityError: z.string().nullable(),
    activityNotice: z.string().nullable(),
    todaysVolume: todaysVolumeSchema.nullable(),
    todaysVolumeError: z.string().nullable(),
  }),
});

export type HomeActivitySnapshot = z.infer<typeof homeActivityResponseSchema>["data"];

/** Once a minute: every read fans out per wallet, and focus re-reads on return to the tab. */
const HOME_ACTIVITY_REFRESH_MS = 60_000;

/**
 * Home's activity list and today's volume, from the one route that builds both. Parsed, not
 * cast: a malformed body is an error, never "no activity" or a $0.00 day.
 */
export async function fetchHomeActivity(
  options: { signal?: AbortSignal } = {}
): Promise<HomeActivitySnapshot> {
  const response = await dashboardRequest("/api/dashboard/home/activity", {
    method: "GET",
    cache: "no-store",
    signal: options.signal,
  });
  const body = homeActivityResponseSchema.safeParse(await response.json().catch(() => null));

  if (!response.ok || !body.success) {
    // No message: each section words its own failure, and the route's text is for its logs.
    throw new Error();
  }

  return body.data.data;
}

/**
 * The activity snapshot both Home designs read. Pass `enabled: false` while neither the list nor
 * the volume is on screen, and nothing is read or polled.
 */
export function useHomeActivitySnapshot(enabled: boolean) {
  return useSWR(enabled ? homeQueryKeys.activity() : null, () => fetchHomeActivity(), {
    revalidateOnFocus: true,
    refreshInterval: HOME_ACTIVITY_REFRESH_MS,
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

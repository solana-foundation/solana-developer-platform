"use client";

import useSWR, { type Key, type SWRConfiguration } from "swr";

/**
 * One dashboard read, as the single value a component branches on. `ready` keeps the last good
 * data through a failed refresh and says so in `refreshError`; `error` is a read that has never
 * answered.
 */
export type DashboardRead<Data> =
  | { status: "loading" }
  | { status: "error"; error: Error }
  | { status: "ready"; data: Data; refreshError: Error | null };

/**
 * How long a read answers a second reader of its key without asking again. Long enough for the
 * components of one page to share a request; short enough that a page returned to after a write
 * elsewhere re-reads on mount. The dashboard's own 10 s window would skip that re-read and leave
 * the page on what it cached before the write.
 */
const REMOUNT_DEDUPE_MS = 2_000;

/**
 * Reads dashboard data the browser owns. Every screen showing the same data passes the same
 * key, so they share one cache entry, one request and one refresh. A page may seed the key from
 * the server with `DashboardReadSeeds`; the cache then takes over.
 *
 * A changed key starts from `loading`, never from the previous key's data: pass
 * `keepPreviousData: true` only where the next key continues the same list (paging).
 */
export function useDashboardRead<Data>(
  key: Key,
  fetcher: () => Promise<Data>,
  config: SWRConfiguration<Data, Error>
): DashboardRead<Data> {
  const { data, error } = useSWR<Data, Error>(key, fetcher, {
    keepPreviousData: false,
    dedupingInterval: REMOUNT_DEDUPE_MS,
    ...config,
  });
  if (data !== undefined) return { status: "ready", data, refreshError: error ?? null };
  if (error) return { status: "error", error };
  return { status: "loading" };
}

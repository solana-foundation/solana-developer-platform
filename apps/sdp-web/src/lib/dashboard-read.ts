"use client";

import { useEffect } from "react";
import useSWR, { type Key, type SWRConfiguration, unstable_serialize, useSWRConfig } from "swr";

/** What a dashboard key holds: the data, and when it was last read successfully. */
export interface DashboardReadValue<Data> {
  data: Data;
  readAt: number;
}

/**
 * One dashboard read, as the single value a component branches on. `ready` keeps the last good
 * data through a failed refresh, says so in `refreshError`, and carries when that data was read;
 * `error` is a read that has never answered. Every status can be re-read with `refresh`, and
 * `validating` is true while a read is in flight.
 */
export type DashboardRead<Data> = (
  | { status: "loading" }
  | { status: "error"; error: Error }
  | { status: "ready"; data: Data; readAt: number; refreshError: Error | null }
) & { validating: boolean; refresh: () => void };

/**
 * How long a read answers a second reader of its key without asking again. Long enough for the
 * components of one page to share a request; short enough that a page returned to after a write
 * elsewhere re-reads on mount. The dashboard's own 10 s window would skip that re-read and leave
 * the page on what it cached before the write.
 */
const REMOUNT_DEDUPE_MS = 2_000;

/**
 * How old a seed may be and still stand as the key's first read. The router keeps a page the
 * sidebar prefetched, seeds included, for minutes, so a page can hand over a seed rendered well
 * before the click; one older than this is shown and then read again. Server and browser
 * clocks can differ by a few seconds, which this allows for.
 */
const SEED_FRESH_MS = 10_000;

/**
 * Seeds a key has already taken as its first read. A kept or restored page hands over the very
 * seed it rendered with, so one seen here again was read before whatever emptied the cache
 * since (a write elsewhere dropping the key): it is shown, and the key is read again.
 */
const takenSeeds = new WeakSet<object>();

/**
 * What the browser last read for a key, without reading it or subscribing to it. For a
 * placeholder that should take the shape of what is about to appear, such as a skeleton with as
 * many rows as the list had last time. Undefined when the key has not been read in this session.
 */
export function useLastDashboardRead<Data>(key: Key): Data | undefined {
  const { cache } = useSWRConfig();
  const value: DashboardReadValue<Data> | undefined = cache.get(unstable_serialize(key))?.data;
  return value?.data;
}

/**
 * Reads dashboard data the browser owns. Every screen showing the same data passes the same
 * key, so they share one cache entry, one request and one refresh. A page may seed the key from
 * the server with `DashboardReadSeeds`.
 *
 * A seed is the first read: the mount that takes it does not ask again, and keeps it in the
 * browser's cache so every later mount starts from it and re-reads. A seed that failed on the
 * server arrives empty, and the browser reads the key itself; so does a mount handed a seed
 * from a page the router kept, once that seed is no longer fresh.
 *
 * A changed key starts from `loading`, never from the previous key's data: pass
 * `keepPreviousData: true` only where the next key continues the same list (paging). Options
 * that receive the key's value (`refreshInterval` as a function) receive a `DashboardReadValue`.
 */
export function useDashboardRead<Data>(
  key: Key,
  fetcher: () => Promise<Data>,
  config: SWRConfiguration<DashboardReadValue<Data>, Error>
): DashboardRead<Data> {
  const { cache, fallback } = useSWRConfig();
  const serializedKey = unstable_serialize(key);
  // Every seed in the dashboard is the promise `seedDashboardRead` made; nothing else sets one.
  const seed: object | undefined = fallback[serializedKey];
  const seeded =
    serializedKey !== "" && cache.get(serializedKey)?.data === undefined && seed !== undefined;
  const options: SWRConfiguration<DashboardReadValue<Data>, Error> = {
    keepPreviousData: false,
    dedupingInterval: REMOUNT_DEDUPE_MS,
    ...config,
  };
  if (seeded) options.revalidateOnMount = false;
  const { data, error, isValidating, mutate } = useSWR<DashboardReadValue<Data>, Error>(
    key,
    async () => ({ data: await fetcher(), readAt: Date.now() }),
    options
  );

  // SWR never stores a seed, so a later mount with nothing cached would take the same seed
  // again, however old. Storing it makes it the key's first read; an empty one is read now.
  useEffect(() => {
    // Another reader of the key in the same commit may already have stored the seed.
    if (!seeded || cache.get(serializedKey)?.data !== undefined) return;
    if (data === undefined) {
      void mutate();
      return;
    }
    const takenBefore = seed !== undefined && takenSeeds.has(seed);
    if (seed !== undefined) takenSeeds.add(seed);
    void mutate(data, {
      revalidate: takenBefore || Date.now() - data.readAt > SEED_FRESH_MS,
    });
  }, [seeded, seed, data, mutate, cache, serializedKey]);

  const control = {
    validating: isValidating,
    refresh: () => {
      void mutate();
    },
  };
  if (data !== undefined) {
    return {
      status: "ready",
      data: data.data,
      readAt: data.readAt,
      refreshError: error ?? null,
      ...control,
    };
  }
  if (error) return { status: "error", error, ...control };
  return { status: "loading", ...control };
}

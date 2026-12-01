"use client";

import { use, useEffect } from "react";
import useSWR, {
  type Arguments,
  type Cache,
  type SWRConfiguration,
  unstable_serialize,
  useSWRConfig,
} from "swr";

/**
 * What a dashboard key holds: the data, and when the read that returned it started. A write
 * after that moment may not be in it, whenever the read finished.
 */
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

/** How long a write is remembered: longer than the router keeps any page and its seed. */
const WRITE_REMEMBERED_MS = 10 * 60_000;

interface DroppedReads {
  matches: (key: Arguments) => boolean;
  at: number;
}

const droppedReads = new WeakMap<Cache, DroppedReads[]>();

/**
 * Records that a write in this session changed the reads `matches` names. A seed rendered
 * before the write no longer stands for those keys: the router can hand over a page it
 * prefetched or kept from before the write, and its seed would show what the write replaced.
 */
export function noteDroppedReads(cache: Cache, matches: (key: Arguments) => boolean): void {
  const now = Date.now();
  const earlier = droppedReads.get(cache);
  const remembered =
    earlier === undefined
      ? []
      : earlier.filter((dropped) => now - dropped.at < WRITE_REMEMBERED_MS);
  droppedReads.set(cache, [...remembered, { matches, at: now }]);
}

/** Whether a write since `readAt` changed `key`. A seed's `readAt` is the server's clock. */
function writtenSince(cache: Cache, key: Arguments, readAt: number): boolean {
  const dropped = droppedReads.get(cache);
  if (dropped === undefined) return false;
  return dropped.some((write) => write.at + SEED_FRESH_MS > readAt && write.matches(key));
}

/**
 * What the browser last read for a key, without reading it or subscribing to it. For a
 * placeholder that should take the shape of what is about to appear, such as a skeleton with as
 * many rows as the list had last time. Undefined when the key has not been read in this session.
 */
export function useLastDashboardRead<Data>(key: Arguments): Data | undefined {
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
 * server arrives empty, and the browser reads the key itself. A seed no longer fresh is shown
 * and read again. A seed rendered before a write to its key in this session is not shown at
 * all: the read is `loading` until the browser's own answer.
 *
 * A changed key starts from `loading`, never from the previous key's data: pass
 * `keepPreviousData: true` only where the next key continues the same list (paging). Options
 * that receive the key's value (`refreshInterval` as a function) receive a `DashboardReadValue`.
 */
export function useDashboardRead<Data>(
  key: Arguments,
  fetcher: () => Promise<Data>,
  config: SWRConfiguration<DashboardReadValue<Data>, Error>
): DashboardRead<Data> {
  const { cache, fallback } = useSWRConfig();
  const serializedKey = unstable_serialize(key);
  const seeded =
    serializedKey !== "" &&
    cache.get(serializedKey)?.data === undefined &&
    fallback[serializedKey] !== undefined;
  // Every seed in the dashboard is the promise `seedDashboardRead` made; nothing else sets one.
  // SWR suspends on the same promise, so reading it here adds no wait. SWR's own `data` cannot
  // stand for the seed: under `keepPreviousData` it is the previous key's rows.
  const seed: DashboardReadValue<Data> | undefined = seeded
    ? use(fallback[serializedKey])
    : undefined;
  const firstRead = seed !== undefined && !writtenSince(cache, key, seed.readAt) ? seed : undefined;
  const options: SWRConfiguration<DashboardReadValue<Data>, Error> = {
    keepPreviousData: false,
    dedupingInterval: REMOUNT_DEDUPE_MS,
    ...config,
  };
  // A seed that stands is the first read, so the mount does not ask again. One that failed or
  // was overwritten is read on mount by SWR, which sends one request however many readers the
  // key has.
  if (seeded) options.revalidateOnMount = firstRead === undefined;
  const { data, error, isValidating, mutate } = useSWR<DashboardReadValue<Data>, Error>(
    key,
    async () => {
      const startedAt = Date.now();
      return { data: await fetcher(), readAt: startedAt };
    },
    options
  );

  // SWR never stores a seed, so a later mount with nothing cached would take the same seed
  // again, however old. Storing it makes it the key's first read.
  useEffect(() => {
    // Another reader of the key in the same commit may already have stored the seed.
    if (firstRead === undefined || cache.get(serializedKey)?.data !== undefined) return;
    void mutate(firstRead, { revalidate: Date.now() - firstRead.readAt > SEED_FRESH_MS });
  }, [firstRead, mutate, cache, serializedKey]);

  const control = {
    validating: isValidating,
    refresh: () => {
      // `mutate()` starts a request even while one is in flight, so a second press waits.
      if (!isValidating) void mutate();
    },
  };
  const held = seeded ? firstRead : data;
  if (held !== undefined) {
    return {
      status: "ready",
      data: held.data,
      readAt: held.readAt,
      refreshError: error ?? null,
      ...control,
    };
  }
  if (error) return { status: "error", error, ...control };
  return { status: "loading", ...control };
}

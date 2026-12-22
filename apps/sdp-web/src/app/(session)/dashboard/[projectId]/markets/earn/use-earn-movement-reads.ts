"use client";

import type { Operation } from "@sdp/types/operations";
import { useMemo, useState } from "react";
import useSWR, { unstable_serialize, useSWRConfig } from "swr";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { OPERATIONS_HISTORY_PAGE_SIZE, walkActiveOperations } from "@/lib/earn-operations";
import {
  EARN_MOVEMENTS_PAGE_SIZE,
  type EarnMovementActiveFilter,
  type EarnMovementHistoryFilter,
  matchesEarnMovementHistory,
} from "./earn-movement-list";
import { isEarnMovement } from "./earn-movement-status";
import { earnQueryKeys } from "./earn-query-key";

/**
 * Pages one filtered read takes while few of its rows carry the word asked: Expired and Deposit
 * failed share a stored status, so a page of failures can name no expiry at all.
 */
const HISTORY_PAGE_BUDGET = 4;

/** A filtered history read: the rows so far, where the next page starts, and which read it is. */
interface EarnMovementHistoryPages {
  operations: Operation[];
  nextCursor: string | null;
  /** Which read of the key this is: a page or a failure begun under an earlier one is dropped. */
  generation: number;
}

/** The older pages Load more read after one read of a filter, which they follow alone. */
interface EarnMovementOlderPages {
  /** The read they follow (`EarnMovementHistoryPages.generation`). */
  generation: number;
  operations: Operation[];
  nextCursor: string | null;
}

/** Filtered history reads so far, so each snapshot names the read it came from. */
let historyReads = 0;

/**
 * Adds an older page to its filter's pages, unless they follow a later read of that filter now.
 *
 * @param held - Each filter's older pages, by its read's key.
 * @param key - The filter the page was read for.
 * @param generation - The read the page followed.
 * @param cursor - Where the page started.
 * @param page - The page read.
 * @returns Each filter's older pages.
 */
function appendOlderPage(
  held: ReadonlyMap<string, EarnMovementOlderPages>,
  key: string,
  generation: number,
  cursor: string,
  page: Omit<EarnMovementHistoryPages, "generation">
): ReadonlyMap<string, EarnMovementOlderPages> {
  const current = held.get(key);
  // One filter's reads only count up, so pages that follow a later read of it stay.
  if (current !== undefined && current.generation > generation) return held;
  const pages =
    current?.generation === generation
      ? current
      : { generation, operations: [], nextCursor: cursor };
  if (pages.nextCursor !== cursor) return held;
  return new Map(held).set(key, {
    generation,
    operations: [...pages.operations, ...page.operations],
    nextCursor: page.nextCursor,
  });
}

/**
 * Reads pages until they hold a page of Activity's rows (or the history ends), within the budget.
 *
 * @param filter - The server filter, and the word its rows are counted by.
 * @param cursor - Where to start; the newest page without one.
 * @returns The rows read and the cursor after them.
 */
async function readMovementHistory(
  filter: EarnMovementHistoryFilter,
  cursor?: string
): Promise<Omit<EarnMovementHistoryPages, "generation">> {
  const { word: _, ...narrowing } = filter;
  const operations: Operation[] = [];
  let next = cursor;
  let listed = 0;
  for (let page = 0; page < HISTORY_PAGE_BUDGET; page += 1) {
    const result = await earnDashboardClient.operations({
      ...narrowing,
      limit: OPERATIONS_HISTORY_PAGE_SIZE,
      cursor: next,
    });
    operations.push(...result.operations);
    listed += result.operations.filter(
      (operation) => isEarnMovement(operation) && matchesEarnMovementHistory(operation, filter)
    ).length;
    if (result.nextCursor === null) return { operations, nextCursor: null };
    if (result.nextCursor === next) throw new Error("Earn operation pagination did not advance");
    next = result.nextCursor;
    if (listed >= EARN_MOVEMENTS_PAGE_SIZE) break;
  }
  return { operations, nextCursor: next ?? null };
}

/** Read once per key: no poll, focus or reconnect read, and no retry storm on a failure. */
const READ_ONCE = {
  // The dashboard keeps a key's data while the next key reads, which would show the last
  // filter's rows under a new one.
  keepPreviousData: false,
  revalidateIfStale: false,
  revalidateOnFocus: false,
  revalidateOnReconnect: false,
  shouldRetryOnError: false,
} as const;

/**
 * Activity's history for a filter, narrowed on the server and read a page at a time on request.
 * It never polls, and the feed and this read never write each other's cache: live work comes
 * from the feed, which watches it and keeps what it watched end (`ended`), and a feed refresh
 * re-reads this one's newest page (`isEarnFilteredMovementKey`). Load more keeps its pages out
 * of that cache too, since SWR drops a read in flight when its key is written.
 *
 * @param filter - The server filter, or null when the feed answers the query alone.
 * @returns The rows read so far (undefined until the first page lands), whether older ones
 *   remain, and the read and paging states.
 */
export function useEarnMovementHistory(filter: EarnMovementHistoryFilter | null) {
  const key = filter === null ? null : earnQueryKeys.movementHistory(filter);
  const { cache, compare } = useSWRConfig();
  const pagesKey = key === null ? null : unstable_serialize(key);
  // Use the same project-scoped SWR provider as the first page, so Back can restore
  // later pages. Keep these cursors separate from reads of the newest page.
  const { data: older, mutate: setOlder } = useSWR<ReadonlyMap<string, EarnMovementOlderPages>>(
    earnQueryKeys.movementOlderPages(),
    null,
    // Maps have no enumerable keys. Each append creates a new map.
    { ...READ_ONCE, compare: Object.is }
  );
  const [paging, setPaging] = useState<{
    key: string;
    generation: number;
    stage: "loading" | "failed";
  } | null>(null);
  const held = pagesKey === null ? undefined : older?.get(pagesKey);
  // A first page may have finished while its filter was unmounted.
  const currentFirst = (): EarnMovementHistoryPages | undefined =>
    pagesKey === null ? undefined : cache.get(pagesKey)?.data;
  // Recheck the newest page on return even after Load more. Don't race an
  // in-flight cursor read for this filter.
  const loadingOlder = paging?.key === pagesKey && paging.stage === "loading";
  const refreshOnReturn = Boolean(filter?.scope) && !loadingOlder;
  const { data, error, isValidating } = useSWR(
    key,
    async (): Promise<EarnMovementHistoryPages | undefined> => {
      if (filter === null) return undefined;
      const pages = await readMovementHistory(filter);
      // Preserve the cursor chain only if the first page still matches in full.
      // An explicit refresh evicts the first page before starting this read.
      const first = currentFirst();
      if (
        first &&
        held?.generation === first.generation &&
        first.nextCursor === pages.nextCursor &&
        compare(first.operations, pages.operations)
      ) {
        return first;
      }
      historyReads += 1;
      return { ...pages, generation: historyReads };
    },
    {
      ...READ_ONCE,
      revalidateIfStale: refreshOnReturn,
      revalidateOnFocus: refreshOnReturn,
      onSuccess: (newest) => {
        if (!newest || pagesKey === null) return;
        // Only an accepted first page supersedes the cursors for this filter.
        void setOlder(
          (current) => {
            const pages = current?.get(pagesKey);
            if (!pages || pages.generation >= newest.generation) return current;
            const remaining = new Map(current);
            remaining.delete(pagesKey);
            return remaining;
          },
          { revalidate: false }
        );
      },
    }
  );
  // A refresh evicts even unmounted filters. Keep only the mounted first page's
  // rows for display while it reloads or shows an error, never its old cursor.
  const [last, setLast] = useState({ cache, pagesKey, rows: data?.operations });
  const sameRead = last.cache === cache && last.pagesKey === pagesKey;
  if (!sameRead || (data && last.rows !== data.operations)) {
    setLast({ cache, pagesKey, rows: data?.operations });
  }
  const firstRows = data?.operations ?? (sameRead ? last.rows : undefined);
  // Cursors and failures belong only to the first page that supplied them.
  const generation = data?.generation;
  const tail = held !== undefined && held.generation === generation ? held : null;
  const stage = paging !== null && paging.generation === generation ? paging.stage : undefined;
  const nextCursor = tail === null ? data?.nextCursor : tail.nextCursor;
  // A refresh is reading the newest page these would follow.
  const refreshing = firstRows !== undefined && isValidating;
  const operations = useMemo(
    () =>
      firstRows === undefined || tail === null ? firstRows : [...firstRows, ...tail.operations],
    [firstRows, tail]
  );
  async function loadMore() {
    const cursor = nextCursor;
    if (filter === null || pagesKey === null || generation === undefined) return;
    if (!cursor || stage === "loading" || refreshing) return;
    setPaging({ key: pagesKey, generation, stage: "loading" });
    try {
      const page = await readMovementHistory(filter, cursor);
      await setOlder(
        (current) => {
          // A late Load more must not re-pin the previous snapshot after a refresh.
          if (currentFirst()?.generation !== generation) return current;
          return appendOlderPage(current ?? new Map(), pagesKey, generation, cursor, page);
        },
        { revalidate: false }
      );
      setPaging((current) => (current?.generation === generation ? null : current));
    } catch {
      setPaging((current) =>
        current?.generation === generation
          ? { key: pagesKey, generation, stage: "failed" }
          : current
      );
    }
  }
  return {
    operations,
    error: error instanceof Error ? error : undefined,
    isLoading: filter !== null && firstRows === undefined && error === undefined,
    hasMore: nextCursor !== null && nextCursor !== undefined,
    isLoadingMore: stage === "loading",
    olderFailed: stage === "failed",
    /** A refresh is reading the newest page, so Load more waits for it. */
    isRefreshing: refreshing,
    loadMore,
  };
}

/** What the walks for one strategy and direction found. */
interface EarnActiveMovementScope {
  /** The strategy and direction walked. */
  scope: string;
  /** The feed's active set the newest walk ran for. */
  readFor: readonly string[];
  /** Every active id a walk ran for: each one's strategy is known, listed or not. */
  classified: ReadonlySet<string>;
  /** The ids the walks listed. A movement keeps its strategy, so one listed stays listed. */
  ids: ReadonlySet<string>;
}

/**
 * The ids of one strategy's active work: the API knows which strategy a withdrawal leaves before
 * SDP records a movement for it, and the feed only says where each one stands. Read once per
 * strategy and direction, and again only when the feed names active work no walk has seen, never
 * on a timer. Work that leaves the active set finished in the strategy it started in, so a
 * completion reads nothing and its row stays listed while it takes its final word.
 *
 * @param filter - The strategy and direction, or null without a strategy.
 * @param activeIds - The feed's active operation ids.
 * @returns The ids, undefined until the first walk for this strategy lands.
 */
export function useEarnActiveMovementIds(
  filter: EarnMovementActiveFilter | null,
  activeIds: readonly string[] | undefined
): { ids: ReadonlySet<string> | undefined; error: Error | undefined } {
  const scope = filter === null ? null : JSON.stringify([filter.strategyId, filter.kind ?? ""]);
  const [known, setKnown] = useState<EarnActiveMovementScope | null>(null);
  const current = known !== null && known.scope === scope ? known : null;
  const readFor =
    current !== null && activeIds?.every((id) => current.classified.has(id))
      ? current.readFor
      : activeIds;
  const key =
    filter === null || readFor === undefined ? null : earnQueryKeys.movementActive(filter, readFor);
  const { data, error } = useSWR(
    key,
    async () => {
      if (filter === null || readFor === undefined) return undefined;
      const operations = await walkActiveOperations(filter);
      return { readFor, ids: new Set(operations.map(({ id }) => id)) };
    },
    READ_ONCE
  );
  if (data !== undefined && scope !== null && data.readFor !== current?.readFor) {
    setKnown({
      scope,
      readFor: data.readFor,
      classified: new Set([...(current?.classified ?? []), ...data.readFor]),
      ids: new Set([...(current?.ids ?? []), ...data.ids]),
    });
  }
  return { ids: current?.ids, error: error instanceof Error ? error : undefined };
}

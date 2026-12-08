"use client";

import type { Operation } from "@sdp/types/operations";
import { useMemo, useState } from "react";
import useSWR from "swr";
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
 * Adds an older page to the pages read after its read, unless another read owns them now.
 *
 * @param current - The older pages held, from whichever read.
 * @param generation - The read the page followed.
 * @param cursor - Where the page started.
 * @param page - The page read.
 * @returns The pages to hold.
 */
function appendOlderPage(
  current: EarnMovementOlderPages | null,
  generation: number,
  cursor: string,
  page: Omit<EarnMovementHistoryPages, "generation">
): EarnMovementOlderPages | null {
  // Reads only count up, so a later read's pages stay.
  if (current !== null && current.generation > generation) return current;
  const pages =
    current?.generation === generation
      ? current
      : { generation, operations: [], nextCursor: cursor };
  if (pages.nextCursor !== cursor) return current;
  return {
    generation,
    operations: [...pages.operations, ...page.operations],
    nextCursor: page.nextCursor,
  };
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
  const { data, error, isValidating } = useSWR(
    filter === null ? null : earnQueryKeys.movementHistory(filter),
    async (): Promise<EarnMovementHistoryPages | undefined> => {
      if (filter === null) return undefined;
      const pages = await readMovementHistory(filter);
      historyReads += 1;
      return { ...pages, generation: historyReads };
    },
    READ_ONCE
  );
  // Older pages and paging belong to the read they follow: another filter, or a refresh that read
  // the newest page again, leaves them behind with any page or failure still to land.
  const generation = data?.generation;
  const [older, setOlder] = useState<EarnMovementOlderPages | null>(null);
  const [paging, setPaging] = useState<{
    generation: number;
    stage: "loading" | "failed";
  } | null>(null);
  const tail = older !== null && older.generation === generation ? older : null;
  const stage = paging !== null && paging.generation === generation ? paging.stage : undefined;
  const nextCursor = tail === null ? data?.nextCursor : tail.nextCursor;
  // A refresh is reading the newest page these would follow.
  const refreshing = data !== undefined && isValidating;
  const operations = useMemo(
    () =>
      data === undefined || tail === null
        ? data?.operations
        : [...data.operations, ...tail.operations],
    [data, tail]
  );
  async function loadMore() {
    const cursor = nextCursor;
    if (filter === null || generation === undefined || !cursor || stage === "loading" || refreshing)
      return;
    setPaging({ generation, stage: "loading" });
    try {
      const page = await readMovementHistory(filter, cursor);
      setOlder((current) => appendOlderPage(current, generation, cursor, page));
      setPaging((current) => (current?.generation === generation ? null : current));
    } catch {
      setPaging((current) =>
        current?.generation === generation ? { generation, stage: "failed" } : current
      );
    }
  }
  return {
    operations,
    error: error instanceof Error ? error : undefined,
    isLoading: filter !== null && data === undefined && error === undefined,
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

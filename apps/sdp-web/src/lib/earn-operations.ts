"use client";

import { isTerminalOperationStatus, type Operation } from "@sdp/types/operations";
import { useEffect, useEffectEvent, useRef } from "react";
import useSWR, { useSWRConfig } from "swr";
import { withWithdrawalsTakenBack } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-pending-exit";
import {
  earnQueryKeys,
  isEarnFilteredMovementKey,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-query-key";
import type { EarnOperationsQuery } from "./earn-client";
import { earnDashboardClient } from "./earn-dashboard-client";
import { type EarnObservationProgress, EarnOperationObserver } from "./earn-operation-observer";
import { useProjectChanges } from "./project-changes";

/** Settlement, rejection and confirmed cancellation stop active operation polling. */
export function isEarnOperationTerminal(operation: Operation): boolean {
  return isTerminalOperationStatus(operation.status);
}

/** One page of movement history: the feed's newest page, and each page Activity reads. */
export const OPERATIONS_HISTORY_PAGE_SIZE = 50;
const OPERATIONS_POLL_MS = 15_000;

function readMovementHistory(cursor?: string) {
  return earnDashboardClient.operations({
    status: "movement",
    limit: OPERATIONS_HISTORY_PAGE_SIZE,
    cursor,
  });
}

/** One cache owns live work and the history snapshot the user is reading. */
export interface EarnOperationsFeed {
  operations: Operation[];
  activeIds: string[];
  nextCursor: string | null;
  expanded: boolean;
  /**
   * What the feed watched end, latest first: operations it held under way and then saw final.
   * It lets an ended row go once that row falls outside the newest page; Activity keeps listing
   * it from here, so a movement never drops out of a list the moment it finishes.
   */
  ended: Operation[];
}

/**
 * Where history paging stands: `refreshing` while a refresh reads the newest page (Load more
 * waits, so that page is kept), `loading` while an older page is read, and `failed` with that
 * page's error until the next page or refresh.
 */
type EarnOperationsPagingStage =
  | { kind: "idle" }
  | { kind: "refreshing" }
  | { kind: "loading" }
  | { kind: "failed"; error: Error };

/**
 * History paging that every reader of the feed shares, so a refresh from any of them resets it:
 * the tab row's read stamp refreshes the workspace's reader while Movements pages its own.
 */
interface EarnOperationsPaging {
  /** Bumped by each refresh; an older page requested before the bump is dropped when it lands. */
  generation: number;
  stage: EarnOperationsPagingStage;
}

const IDLE_PAGING: EarnOperationsPaging = { generation: 0, stage: { kind: "idle" } };

/** Keep the strongest server observation when list and detail reads overlap. */
function preferredObservation(previous: Operation | undefined, incoming: Operation): Operation {
  if (!previous || previous.id !== incoming.id) return incoming;
  if (previous.version !== incoming.version)
    return previous.version > incoming.version ? previous : incoming;
  const previousTerminal = isEarnOperationTerminal(previous);
  const incomingTerminal = isEarnOperationTerminal(incoming);
  if (previousTerminal !== incomingTerminal) return previousTerminal ? previous : incoming;
  return Date.parse(previous.updatedAt) > Date.parse(incoming.updatedAt) ? previous : incoming;
}

function currentObservation(
  id: string | undefined,
  initial: Operation | undefined,
  observed: Operation | undefined
): Operation | undefined {
  const fallback = initial?.id === id ? initial : undefined;
  return observed && observed.id === id ? preferredObservation(fallback, observed) : fallback;
}

/**
 * The feed's order: newest first, then by id, so two made in the same millisecond keep one order.
 */
export function compareOperationsNewestFirst(
  left: Pick<Operation, "createdAt" | "id">,
  right: Pick<Operation, "createdAt" | "id">
): number {
  return (
    Date.parse(right.createdAt) - Date.parse(left.createdAt) || right.id.localeCompare(left.id)
  );
}

/**
 * Operations from several reads as the feed lists them: one row per id, the strongest
 * observation of each, newest first.
 */
export function mergeOperations(...groups: readonly (readonly Operation[])[]): Operation[] {
  const byId = new Map<string, Operation>();
  for (const group of groups) {
    for (const operation of group)
      byId.set(operation.id, preferredObservation(byId.get(operation.id), operation));
  }
  return [...byId.values()].sort(compareOperationsNewestFirst);
}

/** How many operations the feed keeps after watching them end. */
const ENDED_KEPT = 100;

/**
 * The feed's `ended` after a read: operations `held` under way that `observed` shows final go
 * first, and a later observation of one already kept replaces it.
 */
function recordEnded(
  ended: Operation[],
  held: readonly Operation[],
  observed: readonly Operation[]
): Operation[] {
  const underWay = new Set(
    held.filter((operation) => !isEarnOperationTerminal(operation)).map(({ id }) => id)
  );
  const final = new Map(
    observed.filter(isEarnOperationTerminal).map((operation) => [operation.id, operation])
  );
  const newly = [...final.values()].filter(({ id }) => underWay.has(id));
  const newlyIds = new Set(newly.map(({ id }) => id));
  const kept = ended
    .filter(({ id }) => !newlyIds.has(id))
    .map((operation) => {
      const seen = final.get(operation.id);
      return seen === undefined ? operation : preferredObservation(operation, seen);
    });
  if (newly.length === 0 && kept.every((operation, index) => operation === ended[index]))
    return ended;
  return [...newly, ...kept].slice(0, ENDED_KEPT);
}

/**
 * The feed with newer observations of its operations merged in, such as the shared observer's
 * batch or an action's answer, keeping any it saw end.
 *
 * @param current - The feed as cached.
 * @param operations - What was observed.
 * @returns The feed to cache.
 */
export function observeInEarnFeed(
  current: EarnOperationsFeed,
  operations: readonly Operation[]
): EarnOperationsFeed {
  return {
    ...current,
    operations: mergeOperations(current.operations, operations),
    ended: recordEnded(current.ended, current.operations, operations),
  };
}

/**
 * Writes newer observations into the shared feed once it has answered. Before that a write would
 * pass a few operations off as the whole feed, and SWR drops a key's error on any write: a holding
 * with money on its way out would read Active, at a balance that leaves it out.
 *
 * @param config - The SWR cache the feed lives in, and its `mutate`.
 * @param operations - What was observed.
 * @returns Settled once the feed holds them.
 */
export async function publishToEarnFeed(
  { cache, mutate }: Pick<ReturnType<typeof useSWRConfig>, "cache" | "mutate">,
  operations: readonly Operation[]
): Promise<void> {
  const key = earnQueryKeys.operations();
  if (cache.get(key)?.data === undefined) return;
  await mutate<EarnOperationsFeed>(
    key,
    (current) => current && observeInEarnFeed(current, operations),
    { revalidate: false }
  );
}

/**
 * Walk only active work, all of it or one strategy's or wallet's; terminal history is one explicit
 * page at a time.
 */
export async function walkActiveOperations(
  narrowing: Pick<EarnOperationsQuery, "kind" | "strategyId" | "walletId" | "ownerAddress"> = {}
): Promise<Operation[]> {
  const operations: Operation[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 100; page += 1) {
    const result = await earnDashboardClient.operations({
      ...narrowing,
      status: "active",
      limit: 100,
      cursor,
    });
    operations.push(...result.operations);
    if (result.nextCursor === null) return operations;
    if (seen.has(result.nextCursor)) throw new Error("Earn operation pagination did not advance");
    seen.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  throw new Error("Earn operation pagination exceeded its safety limit");
}

/** The most operations one read can name. */
const OPERATIONS_PER_READ = 100;

/** Reads the operations named, in as many requests as they take. */
async function readOperations(ids: readonly string[]): Promise<Operation[]> {
  const signal = AbortSignal.timeout(10_000);
  const batches = Array.from({ length: Math.ceil(ids.length / OPERATIONS_PER_READ) }, (_, index) =>
    ids.slice(index * OPERATIONS_PER_READ, (index + 1) * OPERATIONS_PER_READ)
  );
  const pages = await Promise.all(
    batches.map((batch) =>
      earnDashboardClient.operations(
        { operationIds: batch.join(","), limit: OPERATIONS_PER_READ },
        signal
      )
    )
  );
  if (pages.some(({ nextCursor }) => nextCursor !== null))
    throw new Error("Incomplete operation observation");
  return pages.flatMap(({ operations }) => operations);
}

const operationObservers = new WeakMap<
  ReturnType<typeof useSWRConfig>["cache"],
  EarnOperationObserver
>();

function operationObserver({ cache, mutate }: ReturnType<typeof useSWRConfig>) {
  const existing = operationObservers.get(cache);
  if (existing) return existing;
  const observer = new EarnOperationObserver({
    visible: () => !document.hidden,
    read: (ids) => {
      // SAFETY: only the feed writes this key, always with an EarnOperationsFeed.
      const feed = cache.get(earnQueryKeys.operations())?.data as EarnOperationsFeed | undefined;
      return readOperations(withWithdrawalsTakenBack(ids, feed?.operations));
    },
    // Written in one tick, so one draw shows it all: a toast reads its operation and a list reads
    // the feed, and neither may show an ending before the other.
    publish: async (operations) => {
      await Promise.all([
        ...operations.map((operation) =>
          mutate<Operation>(
            earnQueryKeys.operation(operation.id),
            (current) => preferredObservation(current, operation),
            { revalidate: false }
          )
        ),
        publishToEarnFeed({ cache, mutate }, operations),
      ]);
    },
    reportProgress: async (progress) => {
      await mutate<EarnObservationProgress>(earnQueryKeys.operationProgress(), progress, {
        revalidate: false,
      });
    },
  });
  operationObservers.set(cache, observer);
  return observer;
}

/** Recover every active operation while keeping automatic history reads bounded. */
export function useEarnOperations() {
  const config = useSWRConfig();
  const { cache } = config;
  const observer = operationObserver(config);
  useEffect(() => observer.retain(), [observer]);
  // A worker moved an operation: read it now, and re-read the feed after a missed-hint resync.
  useProjectChanges(
    "operation",
    null,
    (id) => (id === null ? void config.mutate(earnQueryKeys.operations()) : observer.hint(id)),
    { allRows: true }
  );
  const { data: progress } = useSWR<EarnObservationProgress>(
    earnQueryKeys.operationProgress(),
    null
  );
  const key = earnQueryKeys.operations();
  const pagingKey = earnQueryKeys.operationsPaging();
  const { data: paging } = useSWR<EarnOperationsPaging>(pagingKey, null);
  // SAFETY: `key` is private to the feed: this hook's fetcher and mutations and the action
  // callback write it, always with an EarnOperationsFeed.
  const currentFeed = () => cache.get(key)?.data as EarnOperationsFeed | undefined;
  // SAFETY: `pagingKey` is private to this hook and written only through `updatePaging`, which
  // stores an EarnOperationsPaging.
  const currentPaging = () =>
    (cache.get(pagingKey)?.data as EarnOperationsPaging | undefined) ?? IDLE_PAGING;
  const updatePaging = (next: (current: EarnOperationsPaging) => EarnOperationsPaging) =>
    config.mutate<EarnOperationsPaging>(pagingKey, (current) => next(current ?? IDLE_PAGING), {
      revalidate: false,
    });
  async function readFeed(): Promise<EarnOperationsFeed> {
    const expanded = currentFeed()?.expanded === true;
    const [active, recent] = await Promise.all([
      walkActiveOperations(),
      expanded ? undefined : readMovementHistory(),
    ]);
    const previous = currentFeed();
    for (const operation of mergeOperations(
      previous?.operations ?? [],
      recent?.operations ?? [],
      active
    ))
      observer.recordObservation(operation);
    const observed = [...active, ...(recent?.operations ?? [])];
    const observedIds = new Set(observed.map(({ id }) => id));
    for (const operation of observed) observer.recordRead(operation);
    await config.mutate<EarnObservationProgress>(
      earnQueryKeys.operationProgress(),
      (current) => ({
        error: undefined,
        unavailableIds: current?.unavailableIds.filter((id) => !observedIds.has(id)) ?? [],
      }),
      { revalidate: false }
    );
    observer.recover(
      previous?.operations
        .filter(
          (operation) => !isEarnOperationTerminal(operation) && !observedIds.has(operation.id)
        )
        .map(({ id }) => id) ?? []
    );
    return {
      operations: mergeOperations(
        // Retain disappearing rows until the shared observer resolves their outcome.
        expanded
          ? (previous?.operations ?? [])
          : (previous?.operations.filter((operation) => !isEarnOperationTerminal(operation)) ?? []),
        recent?.operations ?? [],
        active
      ),
      activeIds: active.map(({ id }) => id),
      nextCursor: expanded ? (previous?.nextCursor ?? null) : (recent?.nextCursor ?? null),
      expanded,
      ended: recordEnded(previous?.ended ?? [], previous?.operations ?? [], observed),
    };
  }
  const { data, error, isLoading, mutate } = useSWR<EarnOperationsFeed, Error>(
    key,
    () => readFeed(),
    {
      refreshInterval: OPERATIONS_POLL_MS,
      revalidateOnFocus: true,
    }
  );
  async function loadMore(): Promise<void> {
    const cursor = currentFeed()?.nextCursor;
    const { generation, stage } = currentPaging();
    // One page at a time, and none while a refresh reads the newest page it would follow.
    if (
      cursor === null ||
      cursor === undefined ||
      stage.kind === "loading" ||
      stage.kind === "refreshing"
    )
      return;
    // A refresh since this page was requested took the list back to its newest page.
    const outrun = () => currentPaging().generation !== generation;
    await updatePaging((current) => ({ ...current, stage: { kind: "loading" } }));
    let next: EarnOperationsPagingStage = { kind: "idle" };
    try {
      // Freeze the cursor before the request; an older poll must not replace this snapshot.
      await mutate((current) => (current ? { ...current, expanded: true } : current), {
        revalidate: false,
      });
      const page = await readMovementHistory(cursor);
      if (outrun()) return;
      if (page.nextCursor === cursor) throw new Error("Earn operation pagination did not advance");
      await mutate(
        (current) =>
          current
            ? {
                ...current,
                operations: mergeOperations(current.operations, page.operations),
                nextCursor: page.nextCursor,
                expanded: true,
              }
            : current,
        { revalidate: false }
      );
    } catch (caught) {
      next = {
        kind: "failed",
        error: caught instanceof Error ? caught : new Error("Operation history unavailable"),
      };
    }
    if (!outrun()) await updatePaging((current) => ({ ...current, stage: next }));
  }
  return {
    operations: data?.operations,
    activeIds: data?.activeIds,
    /** A failed refresh can leave stale operations in SWR. Older pages are independent. */
    activeError: error,
    /** What the feed watched end, kept after it lets those rows go (`EarnOperationsFeed`). */
    ended: data?.ended,
    error:
      error ??
      (paging?.stage.kind === "failed" ? paging.stage.error : undefined) ??
      progress?.error,
    isLoading,
    historyExpanded: data?.expanded === true,
    hasMore: data?.nextCursor !== null && data?.nextCursor !== undefined,
    isLoadingMore: paging?.stage.kind === "loading",
    /** A refresh is reading the newest page, so Load more waits for it. */
    isRefreshingHistory: paging?.stage.kind === "refreshing",
    /** How many refreshes have started: each takes every reader back to the newest page. */
    refreshes: paging?.generation ?? 0,
    loadMore,
    retry: () => mutate(),
    refresh: async () => {
      // Every reader goes back to the newest page: a page still loading is dropped when it
      // lands, and Load more waits until the newest page is read.
      const generation = currentPaging().generation + 1;
      await updatePaging(() => ({ generation, stage: { kind: "refreshing" } }));
      try {
        // A feed that never answered has no pages to drop, and a write would drop its error.
        if (currentFeed() !== undefined) {
          await mutate((current) => current && { ...current, expanded: false }, {
            revalidate: false,
          });
        }
        // Strategies also owns this refresh. Revalidation alone skips unmounted Activity
        // readers, so invalidate their snapshots and cursors even when the tab is closed.
        const [feed] = await Promise.all([
          mutate(),
          config.mutate(earnQueryKeys.movementOlderPages(), undefined, { revalidate: false }),
          config.mutate(isEarnFilteredMovementKey, undefined, { revalidate: true }),
        ]);
        return feed;
      } finally {
        // A later refresh owns the stage from here.
        await updatePaging((current) =>
          current.generation === generation ? { ...current, stage: { kind: "idle" } } : current
        );
      }
    },
  };
}

/**
 * Read the newest movement page while the shared feed is pinned to older history.
 * Markets is the only caller. The ordinary feed already reads this page when
 * its history is unexpanded.
 */
export function useLatestEarnMovementHistory(enabled: boolean) {
  const { data, isLoading } = useSWR(
    enabled ? earnQueryKeys.latestMovementHistory() : null,
    async () => (await readMovementHistory()).operations,
    { keepPreviousData: false, refreshInterval: OPERATIONS_POLL_MS, revalidateOnFocus: true }
  );
  return { operations: data, isLoading };
}

/**
 * The operation behind one Earn movement, for a "View in Earn" link whose row the feed has not
 * loaded. It is one read per movement: never retried, revalidated or written into the feed's
 * cache, so Needs action and the status watch see only the feed. A failed read names nothing.
 *
 * @param movementId - The linked movement, or null when there is nothing to look up.
 * @returns The operation; null when none is behind the movement or the read failed; undefined
 *   while it reads or with nothing to look up.
 */
export function useEarnLinkedOperation(
  movementId: string | null,
  scope: import("@sdp/types/unified-transactions").ActivityScope = "organization"
): Operation | null | undefined {
  const { data, error } = useSWR(
    movementId === null ? null : earnQueryKeys.linkedOperation(movementId, scope),
    async ([, id]: readonly [string, string, string]) =>
      (await earnDashboardClient.operations({ movementId: id, limit: 1, scope })).operations[0] ??
      null,
    {
      // The dashboard keeps a key's data while the next key reads, which would mark the last
      // link's row while a new one loads.
      keepPreviousData: false,
      revalidateIfStale: false,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      shouldRetryOnError: false,
    }
  );
  if (movementId === null) return undefined;
  return error ? null : data;
}

/**
 * Activity rows observe the feed and shared cache without starting individual timers.
 * An open dialog registers recent accepted work with the one bounded observer.
 */
export function useEarnOperation(
  operationId: string | undefined,
  initial?: Operation,
  onUpdated?: (operation: Operation) => void,
  foreground?: boolean
) {
  const reported = useRef({
    id: operationId,
    observation: initial ? JSON.stringify(initial) : null,
  });
  const config = useSWRConfig();
  const observer = operationObserver(config);
  useEffect(() => {
    if (!foreground) return;
    const release = observer.retain();
    if (operationId) observer.focus(operationId);
    return release;
  }, [observer, foreground, operationId]);
  useProjectChanges("operation", foreground ? operationId : null, () => {
    if (operationId) observer.hint(operationId);
  });
  const { data: progress } = useSWR<EarnObservationProgress>(
    earnQueryKeys.operationProgress(),
    null
  );
  const { data: feed } = useSWR<EarnOperationsFeed>(
    foreground ? earnQueryKeys.operations() : null,
    null
  );
  const { data, error, mutate } = useSWR(
    operationId ? earnQueryKeys.operation(operationId) : null,
    () => earnDashboardClient.operation(operationId ?? ""),
    {
      fallbackData: initial,
      revalidateOnMount: initial === undefined,
      // A section that prepares in place keys this read only once it holds the operation, which
      // SWR treats as a key change rather than a mount: the observation in hand stands, and the
      // shared batch keeps it current, so a new key never reads the operation again.
      revalidateIfStale: false,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      refreshInterval: 0,
    }
  );
  const fromFeed = feed?.operations.find(({ id }) => id === operationId);
  const operation = currentObservation(
    operationId,
    initial,
    currentObservation(operationId, fromFeed, data)
  );
  useEffect(() => {
    if (operation) observer.recordObservation(operation, foreground === true);
  }, [observer, operation, foreground]);
  const notifyUpdated = useEffectEvent((observed: Operation) => onUpdated?.(observed));
  useEffect(() => {
    if (reported.current.id !== operationId) {
      reported.current = { id: operationId, observation: initial ? JSON.stringify(initial) : null };
    }
    if (!operation) return;
    const observation = JSON.stringify(operation);
    if (reported.current.observation === observation) return;
    reported.current.observation = observation;
    // A shared request can finish after its initiating dialog unmounts. Notify
    // the remaining external activity/balance caches after commit; this does
    // not copy child render state into its parent (covered by the unmount test).
    // react-doctor-disable-next-line react-doctor/no-pass-data-to-parent
    // react-doctor-disable-next-line react-doctor/no-pass-live-state-to-parent
    notifyUpdated(operation);
  }, [initial, operation, operationId]);
  const transportError =
    operationId && observer.isWatching(operationId) ? progress?.error : undefined;
  return {
    operation,
    error:
      error ??
      (operationId &&
      progress?.unavailableIds.includes(operationId) &&
      (!operation || !isEarnOperationTerminal(operation))
        ? new Error("An operation observation is unavailable")
        : transportError),
    refresh: () => mutate(),
    update: (operation: Operation) => {
      observer.recordRead(operation, true);
      return mutate(operation, { revalidate: false });
    },
  };
}

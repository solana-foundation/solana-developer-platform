// @vitest-environment jsdom
import type { Operation } from "@sdp/types/operations";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { SWRConfig, unstable_serialize, useSWRConfig } from "swr";
import { afterEach, expect, it, vi } from "vitest";
import { earnQueryKeys } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-query-key";
import {
  testCancellation,
  testPendingWithdrawal,
  testWithdrawalBeingCancelled,
} from "@/test/earn-operations";
import { restoreWindowLocation, setWindowPathname } from "@/test/window-location";
import { DASHBOARD_SWR_CONFIG } from "./dashboard-swr-config";
import { EARN_OPERATION_WATCH_WINDOW_MS } from "./earn-operation-observer";
import {
  type EarnOperationsFeed,
  observeInEarnFeed,
  useEarnLinkedOperation,
  useEarnOperation,
  useEarnOperations,
  useLatestEarnMovementHistory,
} from "./earn-operations";
import { resetProjectChangesForTests } from "./project-changes";

const transport = vi.hoisted(() => vi.fn());
vi.mock("./dashboard-fetch", () => ({ dashboardRequest: transport }));

const prepared: Operation = {
  id: "operation",
  kind: "earn.deposit",
  status: "prepared",
  environment: "sandbox",
  intent: {
    kind: "earn.deposit",
    strategyId: "strategy",
    source: { walletId: "wallet" },
    amount: { mint: "usdc", value: "10" },
  },
  actionId: "action",
  version: 1,
  nextAction: { type: "submit" },
  terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
  buildRef: null,
  resourceRef: null,
  result: null,
  canCancel: false,
  cancelRequestedAt: null,
  error: null,
  createdAt: "2026-11-18T12:00:00.000Z",
  updatedAt: "2026-11-18T12:00:00.000Z",
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("reports changed remote observations once without echoing initial render data", async () => {
  let remote: Operation = {
    ...prepared,
    status: "queued",
    nextAction: { type: "wait", reason: "Queued" },
    updatedAt: "2026-11-18T12:01:00.000Z",
  };
  transport.mockImplementation(async () => Response.json({ data: { operation: remote } }));
  const onUpdated = vi.fn();
  const cache = new Map();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <SWRConfig value={{ provider: () => cache, dedupingInterval: 0 }}>{children}</SWRConfig>
  );
  const { result } = renderHook(() => useEarnOperation(prepared.id, prepared, onUpdated), {
    wrapper,
  });
  expect(onUpdated).not.toHaveBeenCalled();
  await act(() => result.current.refresh());
  await waitFor(() => expect(result.current.operation?.status).toBe("queued"));
  expect(onUpdated).toHaveBeenCalledExactlyOnceWith(remote);

  remote = {
    ...remote,
    status: "awaiting_signature",
    updatedAt: "2026-11-18T12:02:00.000Z",
  };
  await act(() => result.current.refresh());
  expect(onUpdated).toHaveBeenCalledTimes(2);
  expect(onUpdated).toHaveBeenLastCalledWith(remote);
  await act(() => result.current.refresh());
  expect(onUpdated).toHaveBeenCalledTimes(2);
});

function historyOperation(id: string, status: Operation["status"] = "completed"): Operation {
  return {
    ...prepared,
    id,
    status,
    nextAction: status === "completed" ? null : { type: "wait", reason: "Waiting" },
    createdAt: id.startsWith("old") ? "2026-11-17T00:00:00Z" : "2026-11-23T00:00:00Z",
  };
}

function page(operations: Operation[], nextCursor: string | null = null) {
  return Response.json({ data: { operations, nextCursor } });
}

function deferred<Value>() {
  let finish: ((value: Value) => void) | undefined;
  const promise = new Promise<Value>((resolve) => {
    finish = resolve;
  });
  return { promise, resolve: (value: Value) => finish?.(value) };
}

/** The dashboard's SWR settings without deduping, so only the hook's own options hold a read. */
function linkedOperationWrapper() {
  const cache = new Map();
  return ({ children }: { children: ReactNode }) => (
    <SWRConfig
      value={{
        ...DASHBOARD_SWR_CONFIG,
        dedupingInterval: 0,
        errorRetryInterval: 1,
        provider: () => cache,
      }}
    >
      {children}
    </SWRConfig>
  );
}

it("reads the operation behind a linked movement once per movement, a miss included", async () => {
  const found: Operation = {
    ...historyOperation("linked"),
    resourceRef: { kind: "earn.movement", id: "movement" },
  };
  transport.mockImplementation(async (path: string) =>
    page(
      new URL(path, "https://dashboard.test").searchParams.get("movementId") === "movement"
        ? [found]
        : []
    )
  );
  const { result, rerender } = renderHook<
    Operation | null | undefined,
    { movementId: string | null }
  >(({ movementId }) => useEarnLinkedOperation(movementId), {
    wrapper: linkedOperationWrapper(),
    initialProps: { movementId: null },
  });
  expect(result.current).toBeUndefined();
  rerender({ movementId: "movement" });
  await waitFor(() => expect(result.current?.id).toBe("linked"));
  rerender({ movementId: "missing" });
  // A new link never shows the last link's row while its own read is out.
  expect(result.current).toBeUndefined();
  await waitFor(() => expect(result.current).toBeNull());
  rerender({ movementId: "movement" });
  expect(result.current?.id).toBe("linked");
  // SWR revalidates a cached key on the next frame, so give it one.
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  rerender({ movementId: null });
  expect(result.current).toBeUndefined();
  expect(
    transport.mock.calls.map(([path]) => new URL(path, "https://dashboard.test").search)
  ).toEqual([
    "?movementId=movement&limit=1&scope=organization",
    "?movementId=missing&limit=1&scope=organization",
  ]);
});

it("names nothing when a linked movement's read fails, and does not retry it", async () => {
  transport.mockImplementation(async () =>
    Response.json({ error: { code: "VALIDATION_ERROR", message: "Unknown key" } }, { status: 400 })
  );
  const { result } = renderHook(() => useEarnLinkedOperation("movement"), {
    wrapper: linkedOperationWrapper(),
  });
  await waitFor(() => expect(result.current).toBeNull());
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(transport).toHaveBeenCalledOnce();
});

function renderFeed() {
  const cache = new Map();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <SWRConfig value={{ provider: () => cache, dedupingInterval: 0, errorRetryCount: 0 }}>
      {children}
    </SWRConfig>
  );
  return renderHook(
    () => {
      const feed = useEarnOperations();
      const { mutate } = useSWRConfig();
      return {
        ...feed,
        poll: () => mutate(earnQueryKeys.operations()),
        observe: (operation: Operation) =>
          mutate<EarnOperationsFeed>(
            earnQueryKeys.operations(),
            (current) =>
              current
                ? {
                    ...current,
                    operations: current.operations.map((candidate) =>
                      candidate.id === operation.id ? operation : candidate
                    ),
                  }
                : current,
            { revalidate: false }
          ),
      };
    },
    { wrapper }
  );
}

it("polls all active work and only one recent history page", async () => {
  const history = Array.from({ length: 50 }, (_, index) => historyOperation(`history-${index}`));
  transport.mockImplementation(async (path: string) => {
    const query = new URL(path, "https://dashboard.test").searchParams;
    return query.get("status") === "active" ? page([]) : page(history, "older-history");
  });
  const { result } = renderFeed();
  await waitFor(() => expect(result.current.operations).toHaveLength(50));
  expect(transport).toHaveBeenCalledTimes(2);
  expect(
    transport.mock.calls.map(([path]) => new URL(path, "https://dashboard.test").search)
  ).toEqual(expect.arrayContaining(["?status=active&limit=100", "?status=movement&limit=50"]));
  await act(() => result.current.poll());
  expect(transport).toHaveBeenCalledTimes(4);
  expect(transport.mock.calls.every(([path]) => !String(path).includes("cursor="))).toBe(true);
});

it("ends a withdrawal in the same read, and the same draw, as the cancellation that took it back", async () => {
  vi.useFakeTimers();
  const withdrawal = testPendingWithdrawal();
  const cancellation = testCancellation(withdrawal, { createdAt: "2026-11-14T00:00:00Z" });
  let remote = [cancellation, withdrawal];
  const reads: (string | null)[] = [];
  transport.mockImplementation(async (path: string) => {
    const query = new URL(path, "https://dashboard.test").searchParams;
    if (query.get("status") !== null) return page(remote);
    reads.push(query.get("operationIds"));
    return page(remote.filter(({ id }) => query.get("operationIds")?.split(",").includes(id)));
  });
  const cache = new Map();
  // React draws once the tick that wrote is over, so this is what a page could show.
  const drawn = new Set<string>();
  const write = cache.set.bind(cache);
  const toastKey = unstable_serialize(earnQueryKeys.operation(cancellation.id));
  cache.set = (key, value) => {
    queueMicrotask(() => {
      const listed = cache
        .get(earnQueryKeys.operations())
        ?.data?.operations.find(({ id }: Operation) => id === withdrawal.id);
      drawn.add(`${cache.get(toastKey)?.data?.status} ${listed?.status}`);
    });
    return write(key, value);
  };
  const { result } = renderHook(
    () => ({
      feed: useEarnOperations(),
      toast: useEarnOperation(cancellation.id, cancellation, undefined, true),
    }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => cache }}>{children}</SWRConfig>
      ),
    }
  );
  const statuses = () => result.current.feed.operations?.map(({ id, status }) => `${id} ${status}`);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(statuses()).toEqual(["cancel-withdrawal-1 submitted", "withdrawal-1 settling"]);

  remote = [
    { ...cancellation, status: "completed", nextAction: null },
    { ...withdrawal, status: "cancelled", nextAction: null, canCancel: false },
  ];
  drawn.clear();
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect([...drawn]).toEqual(["completed cancelled"]);
  expect(result.current.toast.operation?.status).toBe("completed");
  expect(statuses()).toEqual(["cancel-withdrawal-1 completed", "withdrawal-1 cancelled"]);
  expect(reads).toEqual(["cancel-withdrawal-1,withdrawal-1"]);
});

/** A submission's toast, which watches its operation until it ends. */
function Toast({ operation }: { operation: Operation }) {
  useEarnOperation(operation.id, operation, undefined, true);
  return null;
}

it("names at most a hundred operations a request, and drops none past that", async () => {
  vi.useFakeTimers();
  // Sixty cancellations, each read with the withdrawal it takes back.
  const pairs = Array.from({ length: 60 }, (_, index) =>
    testWithdrawalBeingCancelled(
      testPendingWithdrawal({
        id: `withdrawal-${index}`,
        intent: { kind: "earn.withdraw", positionId: `position-${index}`, amount: { kind: "all" } },
        result: null,
      })
    )
  );
  const active = pairs.flat();
  const reads: number[] = [];
  let cursor: string | null = "more";
  transport.mockImplementation(async (path: string) => {
    const query = new URL(path, "https://dashboard.test").searchParams;
    const ids = query.get("operationIds")?.split(",");
    if (ids === undefined) return page(query.get("status") === "active" ? active : []);
    reads.push(ids.length);
    const ended = active
      .filter(({ id }) => ids.includes(id))
      .map((operation): Operation => ({ ...operation, status: "completed", nextAction: null }));
    return page(ended, ids.length < 100 ? cursor : null);
  });
  const cache = new Map();
  const { result } = renderHook(() => useEarnOperations(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => cache }}>
        {children}
        {pairs.map(([cancellation]) => (
          <Toast key={cancellation.id} operation={cancellation} />
        ))}
      </SWRConfig>
    ),
  });
  const underWay = () =>
    result.current.operations?.filter(({ status }) => status !== "completed").length;
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(underWay()).toBe(120);

  // One request's answer stopped short, so none of the read counts.
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(reads).toEqual([100, 20]);
  expect(result.current.error?.message).toBe("Incomplete operation observation");
  expect(underWay()).toBe(120);

  cursor = null;
  await act(() => vi.advanceTimersByTimeAsync(3_000));
  expect(reads).toEqual([100, 20, 100, 20]);
  expect(result.current.error).toBeUndefined();
  expect(underWay()).toBe(0);
});

it("keeps an old pending exit mounted when it disappears outside recent history", async () => {
  const pending = historyOperation("old-pending", "settling");
  let active = [pending];
  transport.mockImplementation(async (path: string) =>
    new URL(path, "https://dashboard.test").searchParams.get("status") === "active"
      ? page(active)
      : page([historyOperation("recent")])
  );
  const { result } = renderFeed();
  await waitFor(() =>
    expect(result.current.operations?.some(({ id }) => id === pending.id)).toBe(true)
  );
  active = [];
  await act(() => result.current.poll());
  expect(result.current.operations?.find(({ id }) => id === pending.id)?.status).toBe("settling");
  await act(() => result.current.observe(historyOperation(pending.id)));
  expect(result.current.operations?.find(({ id }) => id === pending.id)?.status).toBe("completed");
  await act(() => result.current.poll());
  expect(result.current.operations?.some(({ id }) => id === pending.id)).toBe(false);
});

it("keeps Markets history live without disturbing expanded Activity pages", async () => {
  let latest = historyOperation("snapshot");
  transport.mockImplementation(async (path: string) => {
    const query = new URL(path, "https://dashboard.test").searchParams;
    if (query.get("status") === "active") return page([]);
    if (query.has("cursor")) return page([historyOperation("old-history")], "more");
    return page([latest], "older");
  });
  const { result, rerender } = renderHook(
    ({ overview }) => {
      const feed = useEarnOperations();
      const live = useLatestEarnMovementHistory(overview && feed.historyExpanded);
      const { mutate } = useSWRConfig();
      return { feed, live, pollLive: () => mutate(earnQueryKeys.latestMovementHistory()) };
    },
    { initialProps: { overview: false }, wrapper: linkedOperationWrapper() }
  );
  await waitFor(() => expect(result.current.feed.hasMore).toBe(true));
  expect(transport).toHaveBeenCalledTimes(2);
  await act(() => result.current.feed.loadMore());
  expect(result.current.feed.historyExpanded).toBe(true);
  expect(transport).toHaveBeenCalledTimes(3);

  latest = historyOperation("newly-completed");
  rerender({ overview: true });
  await waitFor(() => expect(result.current.live.operations).toEqual([latest]));
  expect(transport.mock.lastCall?.[0]).toBe("/api/dashboard/operations?status=movement&limit=50");
  expect(result.current.feed.operations?.map(({ id }) => id)).toEqual(["snapshot", "old-history"]);
  expect(result.current.feed.hasMore).toBe(true);

  latest = historyOperation("completed-between-active-polls");
  await act(() => result.current.pollLive());
  expect(result.current.live.operations).toEqual([latest]);
  expect(result.current.feed.operations?.map(({ id }) => id)).toEqual(["snapshot", "old-history"]);
});

it("retains all active pages and identifies a projected terminal observation", async () => {
  const projected = historyOperation("old-just-completed");
  transport.mockImplementation(async (path: string) => {
    const query = new URL(path, "https://dashboard.test").searchParams;
    if (query.get("status") !== "active") return page([]);
    return query.has("cursor")
      ? page([projected])
      : page([historyOperation("waiting", "settling")], "active-next");
  });
  const { result } = renderFeed();
  await waitFor(() => expect(result.current.operations).toHaveLength(2));
  expect(result.current.activeIds).toContain(projected.id);
  expect(transport.mock.calls.some(([path]) => String(path).includes("cursor=active-next"))).toBe(
    true
  );
});

it("freezes expanded history before More and refuses a late poll's replacement snapshot", async () => {
  const latePoll = deferred<Response>();
  const older = deferred<Response>();
  let historyReads = 0;
  transport.mockImplementation(async (path: string) => {
    const query = new URL(path, "https://dashboard.test").searchParams;
    if (query.get("status") === "active") return page([]);
    if (query.has("cursor")) return older.promise;
    historyReads += 1;
    return historyReads === 1 ? page([historyOperation("recent")], "history-2") : latePoll.promise;
  });
  const { result } = renderFeed();
  await waitFor(() => expect(result.current.hasMore).toBe(true));
  let polling: Promise<unknown> | undefined;
  act(() => {
    polling = result.current.poll();
  });
  await waitFor(() => expect(historyReads).toBe(2));
  let loading: Promise<void> | undefined;
  act(() => {
    loading = result.current.loadMore();
  });
  await waitFor(() =>
    expect(transport.mock.calls.some(([path]) => String(path).includes("cursor=history-2"))).toBe(
      true
    )
  );
  await act(async () => {
    older.resolve(page([historyOperation("old-history")], "history-3"));
    await loading;
  });
  expect(result.current.operations?.map(({ id }) => id)).toContain("old-history");
  await act(async () => {
    latePoll.resolve(page([historyOperation("late-poll")], "wrong-cursor"));
    await polling;
  });
  expect(result.current.operations?.map(({ id }) => id)).toContain("old-history");
  expect(result.current.operations?.map(({ id }) => id)).not.toContain("late-poll");
  const before = transport.mock.calls.length;
  await act(() => result.current.poll());
  expect(transport.mock.calls).toHaveLength(before + 1);
  expect(String(transport.mock.calls.at(-1)?.[0])).toContain("status=active");
});

/** Two readers of one feed cache: the workspace's (the read stamp's) and the Activity list's. */
function renderReaders() {
  const cache = new Map();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <SWRConfig value={{ provider: () => cache, dedupingInterval: 0, errorRetryCount: 0 }}>
      {children}
    </SWRConfig>
  );
  return renderHook(
    () => {
      const stamp = useEarnOperations();
      const list = useEarnOperations();
      const { mutate } = useSWRConfig();
      return { stamp, list, poll: () => mutate(earnQueryKeys.operations()) };
    },
    { wrapper }
  );
}

it("clears a failed page's warning on a refresh from another reader of the feed", async () => {
  transport.mockImplementation(async (path: string) => {
    const query = new URL(path, "https://dashboard.test").searchParams;
    if (query.get("status") === "active") return page([]);
    if (query.has("cursor")) throw new Error("Older history unavailable");
    return page([historyOperation("recent")], "history-2");
  });
  const { result } = renderReaders();
  await waitFor(() => expect(result.current.list.hasMore).toBe(true));

  await act(() => result.current.list.loadMore());
  expect(result.current.list.error).toBeDefined();
  expect(result.current.list.activeError).toBeUndefined();
  expect(result.current.list.isLoadingMore).toBe(false);

  await act(() => result.current.stamp.refresh());
  expect(result.current.list.error).toBeUndefined();
});

it("drops an older page that lands after a refresh, so polls keep reading new history", async () => {
  const older = deferred<Response>();
  transport.mockImplementation(async (path: string) => {
    const query = new URL(path, "https://dashboard.test").searchParams;
    if (query.get("status") === "active") return page([]);
    if (query.has("cursor")) return older.promise;
    return page([historyOperation("recent")], "history-2");
  });
  const { result } = renderReaders();
  await waitFor(() => expect(result.current.list.hasMore).toBe(true));
  let loading: Promise<void> | undefined;
  act(() => {
    loading = result.current.list.loadMore();
  });
  await waitFor(() => expect(result.current.list.isLoadingMore).toBe(true));
  await waitFor(() =>
    expect(transport.mock.calls.some(([path]) => String(path).includes("cursor=history-2"))).toBe(
      true
    )
  );

  await act(() => result.current.stamp.refresh());
  expect(result.current.list.isLoadingMore).toBe(false);
  await act(async () => {
    older.resolve(page([historyOperation("old-history")], "history-3"));
    await loading;
  });
  expect(result.current.list.operations?.map(({ id }) => id)).not.toContain("old-history");

  // Back on the newest page, a poll reads recent history as well as active work.
  const before = transport.mock.calls.length;
  await act(() => result.current.poll());
  expect(transport.mock.calls).toHaveLength(before + 2);
});

it("counts each refresh as it starts, and never a poll", async () => {
  const refreshed = deferred<Response>();
  let historyReads = 0;
  transport.mockImplementation(async (path: string) => {
    const query = new URL(path, "https://dashboard.test").searchParams;
    if (query.get("status") === "active") return page([]);
    historyReads += 1;
    return historyReads === 3 ? refreshed.promise : page([historyOperation("recent")]);
  });
  const { result } = renderReaders();
  await waitFor(() => expect(result.current.list.operations).toBeDefined());
  await act(() => result.current.poll());
  expect(historyReads).toBe(2);
  expect(result.current.list.refreshes).toBe(0);

  let refreshing: Promise<unknown> | undefined;
  act(() => {
    refreshing = result.current.stamp.refresh();
  });
  await waitFor(() => expect(result.current.list.refreshes).toBe(1));
  expect(result.current.list.isRefreshingHistory).toBe(true);
  await act(async () => {
    refreshed.resolve(page([historyOperation("recent")]));
    await refreshing;
  });
  expect(result.current.list.refreshes).toBe(1);
});

it("holds Load more while a refresh reads the newest page, then pages from it", async () => {
  const refreshed = deferred<Response>();
  let historyReads = 0;
  transport.mockImplementation(async (path: string) => {
    const query = new URL(path, "https://dashboard.test").searchParams;
    if (query.get("status") === "active") return page([]);
    if (query.has("cursor")) return page([historyOperation("old-history")], null);
    historyReads += 1;
    return historyReads === 1 ? page([historyOperation("recent")], "history-2") : refreshed.promise;
  });
  const { result } = renderReaders();
  await waitFor(() => expect(result.current.list.hasMore).toBe(true));
  let refreshing: Promise<unknown> | undefined;
  act(() => {
    refreshing = result.current.stamp.refresh();
  });
  await waitFor(() => expect(result.current.list.isRefreshingHistory).toBe(true));

  await act(() => result.current.list.loadMore());
  expect(transport.mock.calls.some(([path]) => String(path).includes("cursor="))).toBe(false);

  await act(async () => {
    refreshed.resolve(page([historyOperation("newest")], "history-3"));
    await refreshing;
  });
  expect(result.current.list.isRefreshingHistory).toBe(false);
  await act(() => result.current.list.loadMore());
  expect(transport.mock.calls.some(([path]) => String(path).includes("cursor=history-3"))).toBe(
    true
  );
  expect(result.current.list.operations?.map(({ id }) => id)).toContain("old-history");
});

it("keeps existing history visible when a background read fails", async () => {
  let failed = false;
  transport.mockImplementation(async (path: string) => {
    if (failed)
      return Response.json(
        { error: { code: "PROVIDER_UNAVAILABLE", message: "Unavailable" } },
        { status: 503 }
      );
    return new URL(path, "https://dashboard.test").searchParams.get("status") === "active"
      ? page([])
      : page([historyOperation("visible")]);
  });
  const { result } = renderFeed();
  await waitFor(() => expect(result.current.operations).toHaveLength(1));
  failed = true;
  await act(() => result.current.poll());
  expect(result.current.error).toBeDefined();
  expect(result.current.operations?.[0]?.id).toBe("visible");
});

it("does not expose a late response after switching the project cache scope", async () => {
  const first = deferred<Response>();
  let scope = "first";
  const caches = { first: new Map(), second: new Map() };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <SWRConfig
      key={scope}
      value={{
        provider: () => (scope === "first" ? caches.first : caches.second),
        dedupingInterval: 0,
        errorRetryCount: 0,
      }}
    >
      {children}
    </SWRConfig>
  );
  transport.mockImplementation(async (path: string) => {
    if (new URL(path, "https://dashboard.test").searchParams.get("status") === "active")
      return page([]);
    return scope === "first" ? first.promise : page([historyOperation("second-project")]);
  });
  const { result, rerender } = renderHook(() => useEarnOperations(), { wrapper });
  await waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
  scope = "second";
  rerender();
  await waitFor(() => expect(result.current.operations?.[0]?.id).toBe("second-project"));
  await act(async () => {
    first.resolve(page([historyOperation("first-project")]));
    await first.promise;
  });
  expect(result.current.operations?.map(({ id }) => id)).toEqual(["second-project"]);
});

const queued: Operation = {
  ...prepared,
  status: "queued",
  nextAction: { type: "wait", reason: "Execution queued" },
};

/** Counts detail reads under the dashboard's own SWR defaults, not a test-only dedupe of 0. */
function renderDetailPoll(operation: Operation, foreground?: boolean) {
  transport.mockImplementation(async () => page([operation]));
  const cache = new Map();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => cache }}>{children}</SWRConfig>
  );
  return renderHook(() => useEarnOperation(operation.id, operation, undefined, foreground), {
    wrapper,
  });
}

it("keeps detail polling on time while unrelated workspace renders continue", async () => {
  vi.useFakeTimers();
  const { rerender } = renderDetailPoll(queued, true);
  for (let tick = 0; tick < 5; tick += 1) {
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    rerender();
  }
  expect(transport.mock.calls.length).toBeGreaterThanOrEqual(3);
});

it("reads the dialog's operation in a shared batch every second", async () => {
  vi.useFakeTimers();
  renderDetailPoll(queued, true);
  await act(() => vi.advanceTimersByTimeAsync(6_500));
  expect(transport.mock.calls).toHaveLength(6);
});

it("does not give activity rows or provider waits their own poll timers", async () => {
  vi.useFakeTimers();
  renderDetailPoll(queued);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(transport).not.toHaveBeenCalled();
  cleanup();
  renderDetailPoll({ ...queued, status: "settling" }, true);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(transport).not.toHaveBeenCalled();
});

it("updates an open settlement dialog from the shared feed without another poller", async () => {
  vi.useFakeTimers();
  const settling: Operation = { ...queued, status: "settling" };
  let remote = settling;
  transport.mockImplementation(async (path: string) => {
    const query = new URL(path, "https://dashboard.test").searchParams;
    if (query.get("status") === "active") {
      return page(remote.status === "settling" ? [remote] : []);
    }
    return page([remote]);
  });
  const onUpdated = vi.fn();
  const cache = new Map();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => cache }}>{children}</SWRConfig>
  );
  const { result } = renderHook(
    () => ({
      feed: useEarnOperations(),
      dialog: useEarnOperation(settling.id, settling, onUpdated, true),
    }),
    { wrapper }
  );
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(result.current.dialog.operation?.status).toBe("settling");
  expect(transport).toHaveBeenCalledTimes(2);
  expect(onUpdated).not.toHaveBeenCalled();

  remote = { ...settling, status: "completed", nextAction: null };
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(result.current.feed.operations?.find(({ id }) => id === remote.id)?.status).toBe(
    "completed"
  );
  expect(result.current.dialog.operation?.status).toBe("completed");
  expect(onUpdated).toHaveBeenCalledExactlyOnceWith(remote);
  expect(transport).toHaveBeenCalledTimes(4);
  expect(
    transport.mock.calls.every(
      ([path]) => new URL(path, "https://dashboard.test").pathname === "/api/dashboard/operations"
    )
  ).toBe(true);
});

it("refreshes an expanded history snapshot without blanking the rows being read", async () => {
  const refreshed = deferred<Response>();
  let historyReads = 0;
  transport.mockImplementation(async (path: string) => {
    const query = new URL(path, "https://dashboard.test").searchParams;
    if (query.get("status") === "active") return page([]);
    if (query.has("cursor")) return page([historyOperation("old-history")]);
    historyReads += 1;
    return historyReads === 1 ? page([historyOperation("recent")], "history-2") : refreshed.promise;
  });
  const { result } = renderFeed();
  await waitFor(() => expect(result.current.hasMore).toBe(true));
  await act(() => result.current.loadMore());
  expect(result.current.operations?.map(({ id }) => id)).toContain("old-history");
  let refreshing: Promise<unknown> | undefined;
  act(() => {
    refreshing = result.current.refresh();
  });
  await waitFor(() => expect(historyReads).toBe(2));
  expect(result.current.operations?.map(({ id }) => id)).toContain("old-history");
  await act(async () => {
    refreshed.resolve(page([historyOperation("latest")], "latest-cursor"));
    await refreshing;
  });
  expect(result.current.operations?.map(({ id }) => id)).toEqual(["latest"]);
  expect(result.current.hasMore).toBe(true);
});

function OperationObserver({
  onUpdated,
  foreground,
}: {
  onUpdated: (operation: Operation) => void;
  foreground?: boolean;
}) {
  useEarnOperation(queued.id, queued, onUpdated, foreground);
  return null;
}

function FeedOwner() {
  useEarnOperations();
  return null;
}

it("reports a shared observation after its original dialog has closed", async () => {
  vi.useFakeTimers();
  const pending = deferred<Response>();
  transport.mockImplementation((path: string) =>
    path.includes("operationIds=") ? pending.promise : Promise.resolve(page([queued]))
  );
  const cache = new Map();
  const first = vi.fn();
  const remaining = vi.fn();
  const view = (dialogOpen: boolean) => (
    <SWRConfig value={{ provider: () => cache }}>
      <FeedOwner />
      {dialogOpen ? <OperationObserver key="dialog" onUpdated={first} foreground /> : null}
      <OperationObserver key="activity" onUpdated={remaining} />
    </SWRConfig>
  );
  const rendered = render(view(true));
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(transport.mock.calls.filter(([path]) => path.includes("operationIds="))).toHaveLength(1);
  rendered.rerender(view(false));
  const completed = historyOperation(queued.id);
  await act(async () => {
    pending.resolve(page([completed]));
    await pending.promise;
  });
  expect(remaining).toHaveBeenCalledExactlyOnceWith(completed);
  expect(first).not.toHaveBeenCalled();
});

/** The feed's reads so far; each also asks for its history page. */
function feedReads(): number {
  return transport.mock.calls.filter(([path]) => path.includes("status=active")).length;
}

it("keeps the feed going through a long outage under a toast that outlived the page it came from", async () => {
  vi.useFakeTimers();
  let up = true;
  transport.mockImplementation(async () =>
    up ? page([queued]) : new Response(null, { status: 503 })
  );
  const cache = new Map();
  const view = (path: string) => (
    <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => cache }}>
      <OperationObserver onUpdated={vi.fn()} foreground />
      <FeedOwner key={path} />
    </SWRConfig>
  );
  const pass = async (seconds: number) => {
    for (let second = 0; second < seconds; second += 1)
      await act(() => vi.advanceTimersByTimeAsync(1_000));
  };
  const rendered = render(view("strategies"));
  await pass(20);
  // The new page's reader subscribes after the toast's, which SWR now sends every retry to.
  rendered.rerender(view("movements"));
  up = false;
  // Past the toast's own watch of the operation, whose answers would clear the feed's error.
  await pass(EARN_OPERATION_WATCH_WINDOW_MS / 1_000 + 30);
  up = true;
  await pass(60);
  expect(cache.get(earnQueryKeys.operations())?.error).toBeUndefined();
  const recovered = feedReads();
  await pass(30);
  expect(feedReads()).toBe(recovered + 2);
});

it("reads the feed once after a reconnect, however many readers it has", async () => {
  setWindowPathname("/dashboard/prj_abc/markets/earn");
  let resync: (() => void) | undefined;
  const changes = new ReadableStream<Uint8Array>({
    start(controller) {
      const message = new TextEncoder().encode("event: resync\ndata: {}\n\n");
      resync = () => controller.enqueue(message);
    },
  });
  transport.mockImplementation(async (path: string) =>
    path === "/api/dashboard/changes" ? new Response(changes) : page([queued])
  );
  const cache = new Map();
  try {
    render(
      <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => cache }}>
        <FeedOwner />
        <FeedOwner />
        <FeedOwner />
      </SWRConfig>
    );
    const answered = () =>
      waitFor(() => expect(cache.get(earnQueryKeys.operations())?.isValidating).toBe(false));
    await answered();
    expect(feedReads()).toBe(1);
    resync?.();
    await waitFor(() => expect(feedReads()).toBe(2));
    await answered();
    expect(feedReads()).toBe(2);
  } finally {
    resetProjectChangesForTests();
    restoreWindowLocation();
  }
});

it("never lets a stale same-version detail cache reopen a terminal parent observation", async () => {
  transport.mockImplementation(async () => Response.json({ data: { operation: prepared } }));
  const cache = new Map();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <SWRConfig value={{ provider: () => cache, dedupingInterval: 0 }}>{children}</SWRConfig>
  );
  const { result, rerender } = renderHook(
    ({ initial }: { initial: Operation }) => useEarnOperation(initial.id, initial),
    { wrapper, initialProps: { initial: prepared } }
  );
  await act(() => result.current.refresh());
  expect(transport).toHaveBeenCalledTimes(1);
  const completed = { ...historyOperation(prepared.id), updatedAt: "2026-11-18T11:00:00Z" };
  rerender({ initial: completed });
  expect(result.current.operation?.status).toBe("completed");
  await act(() => result.current.refresh());
  expect(result.current.operation?.status).toBe("completed");
});

it("uses newer movement evidence from the feed over a same-version submitted detail cache", async () => {
  const submitted: Operation = { ...queued, status: "submitted" };
  transport.mockImplementation(async () => Response.json({ data: { operation: submitted } }));
  const onUpdated = vi.fn();
  const cache = new Map();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <SWRConfig value={{ provider: () => cache, dedupingInterval: 0 }}>{children}</SWRConfig>
  );
  const { result, rerender } = renderHook(
    ({ initial }: { initial: Operation }) => useEarnOperation(initial.id, initial, onUpdated),
    { wrapper, initialProps: { initial: submitted } }
  );
  await act(() => result.current.refresh());
  expect(onUpdated).not.toHaveBeenCalled();
  const settling: Operation = {
    ...submitted,
    status: "settling",
    updatedAt: "2026-11-19T00:00:00Z",
  };
  rerender({ initial: settling });
  expect(result.current.operation?.status).toBe("settling");
  expect(onUpdated).toHaveBeenCalledExactlyOnceWith(settling);
  await act(() => result.current.refresh());
  expect(result.current.operation?.status).toBe("settling");
  expect(onUpdated).toHaveBeenCalledTimes(1);
});

it("reports feed-first escrow changes without waiting for a detail poll", async () => {
  const onUpdated = vi.fn();
  const { rerender } = renderHook(
    ({ initial }: { initial: Operation }) => useEarnOperation(initial.id, initial, onUpdated),
    { initialProps: { initial: queued } }
  );
  const settling: Operation = { ...queued, status: "settling", updatedAt: "2026-11-19T00:00:00Z" };
  rerender({ initial: settling });
  expect(onUpdated).toHaveBeenCalledExactlyOnceWith(settling);
  expect(transport).not.toHaveBeenCalled();
});

function Activity({ id }: { id: string }) {
  useEarnOperation(id, { ...queued, id });
  return null;
}

it("shows completion within one second with 500 pending activity observers", async () => {
  vi.useFakeTimers();
  const startedAt = Date.now();
  const completed = historyOperation(queued.id);
  const onUpdated = vi.fn();
  const cache = new Map();
  transport.mockImplementation(async () =>
    page([Date.now() - startedAt >= 500 ? completed : queued])
  );
  render(
    <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => cache }}>
      <OperationObserver onUpdated={onUpdated} foreground />
      {Array.from({ length: 500 }, (_, i) => `pending-${i}`).map((id) => (
        <Activity key={id} id={id} />
      ))}
    </SWRConfig>
  );
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(onUpdated).toHaveBeenCalledExactlyOnceWith(completed);
  expect(transport).toHaveBeenCalledTimes(1);
  expect(transport.mock.calls[0]?.[0]).toContain("operationIds=operation");
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(transport).toHaveBeenCalledTimes(1);
});

it.each(["queued", "settling"] as const)(
  "isolates unavailable %s operations across feed refreshes",
  async (status) => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const revoked = historyOperation("revoked", status);
    const healthy = historyOperation("healthy", "queued");
    transport.mockImplementation(async (path: string) => {
      const query = new URL(path, "https://dashboard.test").searchParams;
      return query.has("operationIds") || Date.now() - startedAt >= 1_000
        ? page([healthy])
        : page([revoked, healthy]);
    });
    const cache = new Map();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => cache }}>{children}</SWRConfig>
    );
    const { result, rerender } = renderHook(
      ({ open }) => ({
        feed: useEarnOperations(),
        revoked: useEarnOperation(revoked.id, revoked, undefined, open),
        healthy: useEarnOperation(healthy.id, healthy, undefined, true),
      }),
      { wrapper, initialProps: { open: true } }
    );
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    await act(() => vi.advanceTimersByTimeAsync(7_000));
    expect(result.current.revoked.error?.message).toBe("An operation observation is unavailable");
    expect(result.current.revoked.operation?.status).toBe(status);
    expect(result.current.healthy.error).toBeUndefined();
    expect(result.current.feed.error).toBeUndefined();
    const revokedReads = () =>
      transport.mock.calls.filter(([path]) =>
        new URL(path, "https://dashboard.test").searchParams
          .get("operationIds")
          ?.split(",")
          .includes(revoked.id)
      ).length;
    expect(revokedReads()).toBe(3);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(revokedReads()).toBe(3);
    rerender({ open: false });
    rerender({ open: true });
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(revokedReads()).toBe(4);
  }
);

it("keeps what the feed watched end, latest first, up to a hundred", () => {
  const underWay = (id: string): Operation => ({ ...prepared, id, status: "settling" });
  const final = (operation: Operation, version = operation.version + 1): Operation => ({
    ...operation,
    status: "completed",
    nextAction: null,
    version,
  });
  const held = Array.from({ length: 101 }, (_, index) => underWay(`exit-${index}`));
  let feed = observeInEarnFeed(undefined, held);
  expect(feed.ended).toEqual([]);

  // Final when first seen: nothing the feed watched has ended.
  feed = observeInEarnFeed(feed, [final(underWay("done"))]);
  expect(feed.ended).toEqual([]);

  for (const operation of held) feed = observeInEarnFeed(feed, [final(operation)]);
  expect(feed.ended).toHaveLength(100);
  expect(feed.ended[0]?.id).toBe("exit-100");
  expect(feed.ended.at(-1)?.id).toBe("exit-1");

  // A later read of one kept replaces it where it stands.
  const exit = held[50];
  if (exit === undefined) throw new Error("Expected a held exit");
  feed = observeInEarnFeed(feed, [final(exit, 3)]);
  expect(feed.ended.find(({ id }) => id === "exit-50")?.version).toBe(3);
  expect(feed.ended[0]?.id).toBe("exit-100");
});

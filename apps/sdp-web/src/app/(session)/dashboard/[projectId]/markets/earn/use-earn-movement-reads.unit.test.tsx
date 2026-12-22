// @vitest-environment jsdom

import { act, cleanup, fireEvent, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { SWRConfig, useSWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { DASHBOARD_SWR_CONFIG } from "@/lib/dashboard-swr-config";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { useEarnOperations } from "@/lib/earn-operations";
import { testEarnOperation } from "@/test/earn-operations";
import type { EarnMovementHistoryFilter } from "./earn-movement-list";
import { isEarnFilteredMovementKey } from "./earn-query-key";
import { useEarnMovementHistory } from "./use-earn-movement-reads";

type OperationsPage = Awaited<ReturnType<typeof earnDashboardClient.operations>>;

const FILTER: EarnMovementHistoryFilter = { status: "movement", strategyId: "treasury" };
const RESERVE: EarnMovementHistoryFilter = { ...FILTER, strategyId: "reserve" };

/** The newest page: more than a page of Activity's rows, with older ones behind it. */
const NEWEST: OperationsPage = {
  operations: Array.from({ length: 30 }, (_, index) =>
    testEarnOperation({ id: `deposit-${index}` })
  ),
  nextCursor: "older",
};

/** The last page behind it. */
const OLDER: OperationsPage = {
  operations: [testEarnOperation({ id: "deposit-older" })],
  nextCursor: null,
};

/** The newest page a refresh reads once a deposit has started since. */
const REFRESHED: OperationsPage = {
  operations: [testEarnOperation({ id: "deposit-new" }), ...NEWEST.operations],
  nextCursor: "older",
};

let read: MockInstance<typeof earnDashboardClient.operations>;

/** Filtered history with direct revalidation. Use renderStamp for the shared workspace refresh. */
function renderHistory(filter: EarnMovementHistoryFilter = FILTER, cache = new Map()) {
  return renderHook(
    ({ filter }: { filter: EarnMovementHistoryFilter }) => {
      const { mutate } = useSWRConfig();
      return {
        history: useEarnMovementHistory(filter),
        refresh: () => mutate(isEarnFilteredMovementKey),
      };
    },
    {
      initialProps: { filter },
      wrapper: ({ children }: { children: ReactNode }) => (
        <SWRConfig
          value={{
            ...DASHBOARD_SWR_CONFIG,
            provider: () => cache,
          }}
        >
          {children}
        </SWRConfig>
      ),
    }
  );
}

function renderStamp(cache = new Map()) {
  return renderHook(() => useEarnOperations(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => cache }}>{children}</SWRConfig>
    ),
  });
}

/** The ids a read lists, in order. */
const idsOf = (operations: readonly { id: string }[] | undefined) =>
  operations?.map(({ id }) => id);

beforeEach(() => {
  read = vi.spyOn(earnDashboardClient, "operations");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// Move past the dashboard's focus throttle and request deduplication windows.
async function returnToTab() {
  await act(() => vi.advanceTimersByTimeAsync(16_000));
  fireEvent.focus(window);
  await act(() => vi.advanceTimersByTimeAsync(0));
}

describe("useEarnMovementHistory paging", () => {
  it.each(["customers", "all"] as const)(
    "retains mounted %s rows while refreshing and on failure, without reusing stale cursors",
    async (scope) => {
      const cache = new Map();
      const filter = { ...FILTER, scope };
      read
        .mockResolvedValueOnce(NEWEST)
        .mockResolvedValueOnce(OLDER)
        .mockResolvedValue({ operations: [], nextCursor: null });
      const view = renderHistory(filter, cache);
      await waitFor(() => expect(view.result.current.history.operations).toHaveLength(30));
      await act(() => view.result.current.history.loadMore());
      expect(view.result.current.history.operations).toHaveLength(31);
      const stamp = renderStamp(cache);
      await waitFor(() => expect(stamp.result.current.operations).toBeDefined());
      const pending = Promise.withResolvers<OperationsPage>();
      read.mockImplementation(async (params) =>
        params?.strategyId ? pending.promise : { operations: [], nextCursor: null }
      );
      let refreshing: Promise<unknown> | undefined;
      act(() => {
        refreshing = stamp.result.current.refresh();
      });
      await waitFor(() => expect(view.result.current.history.isRefreshing).toBe(true));
      expect(view.result.current.history.operations).toEqual(NEWEST.operations);
      expect(view.result.current.history.isLoading).toBe(false);
      await act(async () => {
        pending.reject(new Error("offline"));
        await refreshing;
      });
      expect(view.result.current.history.error?.message).toBe("offline");
      expect(view.result.current.history.operations).toEqual(NEWEST.operations);
      expect(view.result.current.history.hasMore).toBe(false);
      read.mockImplementation(async (params) =>
        params?.strategyId ? REFRESHED : { operations: [], nextCursor: null }
      );
      await act(() => stamp.result.current.refresh());
      await waitFor(() =>
        expect(view.result.current.history.operations?.[0].id).toBe("deposit-new")
      );
    }
  );

  it.each(["customers", "all"] as const)(
    "discards unmounted %s pages on a refresh from Strategies",
    async (scope) => {
      const cache = new Map();
      const filter = { ...FILTER, scope };
      read
        .mockResolvedValueOnce(NEWEST)
        .mockResolvedValueOnce(OLDER)
        .mockResolvedValue({ operations: [], nextCursor: null });
      const first = renderHistory(filter, cache);
      await waitFor(() => expect(first.result.current.history.operations).toHaveLength(30));
      await act(() => first.result.current.history.loadMore());
      expect(first.result.current.history.operations).toHaveLength(31);
      first.unmount();

      const stamp = renderStamp(cache);
      await waitFor(() => expect(stamp.result.current.operations).toBeDefined());
      await act(() => stamp.result.current.refresh());
      stamp.unmount();

      read.mockResolvedValue(REFRESHED);
      const back = renderHistory(filter, cache);
      await waitFor(() =>
        expect(back.result.current.history.operations?.[0].id).toBe("deposit-new")
      );
      expect(back.result.current.history.hasMore).toBe(true);
      expect(idsOf(back.result.current.history.operations)).not.toContain("deposit-older");
    }
  );

  it.each(["customers", "all"] as const)(
    "refreshes %s on focus after a failed Load more and a manual refresh",
    async (scope) => {
      vi.useFakeTimers();
      const older = Promise.withResolvers<OperationsPage>();
      read
        .mockResolvedValueOnce(NEWEST)
        .mockReturnValueOnce(older.promise)
        .mockResolvedValueOnce(NEWEST)
        .mockResolvedValue(REFRESHED);
      const { result } = renderHistory({ ...FILTER, scope });
      await act(() => vi.advanceTimersByTimeAsync(0));

      let loading: Promise<void> | undefined;
      act(() => {
        loading = result.current.history.loadMore();
      });
      await returnToTab();
      expect(read).toHaveBeenCalledTimes(2);
      await act(async () => {
        older.reject(new Error("offline"));
        await loading;
      });
      expect(result.current.history.olderFailed).toBe(true);

      await act(() => result.current.refresh());
      expect(result.current.history.olderFailed).toBe(false);
      expect(read).toHaveBeenCalledTimes(3);
      await returnToTab();
      expect(read).toHaveBeenCalledTimes(4);
      expect(result.current.history.operations?.[0].id).toBe("deposit-new");
    }
  );

  it.each(["customers", "all"] as const)(
    "refreshes %s on focus after Load more fails without a manual refresh",
    async (scope) => {
      vi.useFakeTimers();
      read
        .mockResolvedValueOnce(NEWEST)
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValue(REFRESHED);
      const { result } = renderHistory({ ...FILTER, scope });
      await act(() => vi.advanceTimersByTimeAsync(0));
      await act(() => result.current.history.loadMore());
      expect(result.current.history.olderFailed).toBe(true);

      await returnToTab();
      expect(result.current.history.olderFailed).toBe(false);
      expect(result.current.history.operations?.[0].id).toBe("deposit-new");
    }
  );

  it.each(["customers", "all"] as const)(
    "rechecks %s on focus and retains older rows only while the first page is unchanged",
    async (scope) => {
      vi.useFakeTimers();
      read
        .mockResolvedValueOnce(NEWEST)
        .mockResolvedValueOnce(OLDER)
        .mockResolvedValueOnce(structuredClone(NEWEST))
        .mockResolvedValue(REFRESHED);
      const { result } = renderHistory({ ...FILTER, scope });
      await act(() => vi.advanceTimersByTimeAsync(0));
      await act(() => result.current.history.loadMore());
      await returnToTab();
      expect(read).toHaveBeenCalledTimes(3);
      expect(result.current.history.operations?.at(-1)?.id).toBe("deposit-older");
      await returnToTab();
      expect(result.current.history.operations?.[0].id).toBe("deposit-new");
      expect(result.current.history.hasMore).toBe(true);
      expect(idsOf(result.current.history.operations)).not.toContain("deposit-older");
    }
  );

  it.each(["customers", "all"] as const)(
    "rechecks a cached %s first page on remount and drops older rows if the cursor changes",
    async (scope) => {
      vi.useFakeTimers();
      const cache = new Map();
      const filter = { ...FILTER, scope };
      read
        .mockResolvedValueOnce(NEWEST)
        .mockResolvedValueOnce(OLDER)
        .mockResolvedValueOnce(structuredClone(NEWEST))
        .mockResolvedValueOnce({ ...NEWEST, nextCursor: "changed" });
      const first = renderHistory(filter, cache);
      await act(() => vi.advanceTimersByTimeAsync(0));
      await act(() => first.result.current.history.loadMore());
      first.unmount();
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      const back = renderHistory(filter, cache);
      await act(() => vi.advanceTimersByTimeAsync(50));
      expect(read).toHaveBeenCalledTimes(3);
      expect(back.result.current.history.operations?.at(-1)?.id).toBe("deposit-older");
      back.unmount();
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      const latest = renderHistory(filter, cache);
      await act(() => vi.advanceTimersByTimeAsync(50));
      expect(read).toHaveBeenCalledTimes(4);
      expect(latest.result.current.history.operations).toEqual(NEWEST.operations);
      expect(latest.result.current.history.hasMore).toBe(true);
    }
  );

  it("clears a failed Load more once a refresh reads the newest page, even unchanged", async () => {
    read
      .mockResolvedValueOnce(NEWEST)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(NEWEST);
    const { result } = renderHistory();
    await waitFor(() => expect(result.current.history.operations).toHaveLength(30));

    await act(() => result.current.history.loadMore());
    expect(result.current.history.olderFailed).toBe(true);

    await act(() => result.current.refresh());
    expect(read).toHaveBeenCalledTimes(3);
    expect(result.current.history.olderFailed).toBe(false);
    expect(result.current.history.hasMore).toBe(true);
  });

  it("drops a Load more failure that lands after a refresh", async () => {
    const older = Promise.withResolvers<OperationsPage>();
    read
      .mockResolvedValueOnce(NEWEST)
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(NEWEST);
    const { result } = renderHistory();
    await waitFor(() => expect(result.current.history.operations).toHaveLength(30));

    let loading: Promise<void> | undefined;
    act(() => {
      loading = result.current.history.loadMore();
    });
    expect(result.current.history.isLoadingMore).toBe(true);
    await act(() => result.current.refresh());
    expect(result.current.history.isLoadingMore).toBe(false);

    await act(async () => {
      older.reject(new Error("offline"));
      await loading;
    });
    expect(result.current.history.olderFailed).toBe(false);
    expect(result.current.history.hasMore).toBe(true);
  });

  it("does not pause customer focus refresh when an old cursor resolves late", async () => {
    vi.useFakeTimers();
    const older = Promise.withResolvers<OperationsPage>();
    read
      .mockResolvedValueOnce(NEWEST)
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(NEWEST)
      .mockResolvedValue(REFRESHED);
    const { result } = renderHistory({ ...FILTER, scope: "customers" });
    await act(() => vi.advanceTimersByTimeAsync(0));
    let loading: Promise<void> | undefined;
    act(() => {
      loading = result.current.history.loadMore();
    });
    await act(() => result.current.refresh());
    await act(async () => {
      older.resolve(OLDER);
      await loading;
    });
    expect(result.current.history.operations).toHaveLength(30);
    await returnToTab();
    expect(result.current.history.operations?.[0].id).toBe("deposit-new");
  });

  it("drops an older page that lands after a refresh", async () => {
    const older = Promise.withResolvers<OperationsPage>();
    read
      .mockResolvedValueOnce(NEWEST)
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(NEWEST);
    const { result } = renderHistory();
    await waitFor(() => expect(result.current.history.operations).toHaveLength(30));

    let loading: Promise<void> | undefined;
    act(() => {
      loading = result.current.history.loadMore();
    });
    await act(() => result.current.refresh());

    await act(async () => {
      older.resolve(OLDER);
      await loading;
    });
    expect(result.current.history.operations).toHaveLength(30);
    expect(result.current.history.hasMore).toBe(true);
    expect(result.current.history.isLoadingMore).toBe(false);
  });

  it("keeps a refresh that an older page lands during", async () => {
    const older = Promise.withResolvers<OperationsPage>();
    const newest = Promise.withResolvers<OperationsPage>();
    read
      .mockResolvedValueOnce(NEWEST)
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newest.promise);
    const { result } = renderHistory();
    await waitFor(() => expect(result.current.history.operations).toHaveLength(30));

    let loading: Promise<void> | undefined;
    act(() => {
      loading = result.current.history.loadMore();
    });
    let refreshing: Promise<unknown> | undefined;
    act(() => {
      refreshing = result.current.refresh();
    });
    await act(async () => {
      older.resolve(OLDER);
      await loading;
    });
    await act(async () => {
      newest.resolve(REFRESHED);
      await refreshing;
    });
    expect(idsOf(result.current.history.operations)).toEqual(idsOf(REFRESHED.operations));
    expect(result.current.history.hasMore).toBe(true);
  });

  it("holds Load more while a refresh reads the newest page", async () => {
    const newest = Promise.withResolvers<OperationsPage>();
    read
      .mockResolvedValueOnce(NEWEST)
      .mockReturnValueOnce(newest.promise)
      .mockResolvedValueOnce(OLDER);
    const { result } = renderHistory();
    await waitFor(() => expect(result.current.history.operations).toHaveLength(30));

    let refreshing: Promise<unknown> | undefined;
    act(() => {
      refreshing = result.current.refresh();
    });
    expect(result.current.history.isRefreshing).toBe(true);
    await act(() => result.current.history.loadMore());
    expect(read).toHaveBeenCalledTimes(2);

    await act(async () => {
      newest.resolve(NEWEST);
      await refreshing;
    });
    expect(result.current.history.isRefreshing).toBe(false);
    await act(() => result.current.history.loadMore());
    expect(read).toHaveBeenCalledTimes(3);
    expect(result.current.history.operations).toHaveLength(31);
    expect(result.current.history.hasMore).toBe(false);
  });

  it("lets Load more go on once a refresh fails", async () => {
    read
      .mockResolvedValueOnce(NEWEST)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(OLDER);
    const { result } = renderHistory();
    await waitFor(() => expect(result.current.history.operations).toHaveLength(30));

    await act(() => result.current.refresh());
    expect(result.current.history.isRefreshing).toBe(false);
    await act(() => result.current.history.loadMore());
    expect(read).toHaveBeenCalledTimes(3);
    expect(result.current.history.operations).toHaveLength(31);
  });

  it("restores older customer pages only within the same dashboard cache", async () => {
    read.mockResolvedValueOnce(NEWEST).mockResolvedValueOnce(OLDER).mockResolvedValue(REFRESHED);
    const cache = new Map();
    const filter = { ...FILTER, scope: "customers" } as const;
    const first = renderHistory(filter, cache);
    await waitFor(() => expect(first.result.current.history.operations).toHaveLength(30));
    await act(() => first.result.current.history.loadMore());
    first.unmount();
    const back = renderHistory(filter, cache);
    expect(back.result.current.history.operations?.at(-1)?.id).toBe("deposit-older");
    expect(read).toHaveBeenCalledTimes(2);
    const elsewhere = renderHistory(filter);
    await waitFor(() =>
      expect(elsewhere.result.current.history.operations?.[0].id).toBe("deposit-new")
    );
    expect(elsewhere.result.current.history.operations?.at(-1)?.id).not.toBe("deposit-older");
  });

  it("keeps paging a filter it returns to after paging another", async () => {
    read
      .mockResolvedValueOnce(NEWEST)
      .mockResolvedValueOnce(NEWEST)
      .mockResolvedValueOnce(OLDER)
      .mockResolvedValueOnce(OLDER);
    const { result, rerender } = renderHistory();
    await waitFor(() => expect(result.current.history.operations).toHaveLength(30));

    rerender({ filter: RESERVE });
    expect(result.current.history.operations).toBeUndefined();
    await waitFor(() => expect(result.current.history.operations).toHaveLength(30));
    await act(() => result.current.history.loadMore());
    expect(result.current.history.operations).toHaveLength(31);

    rerender({ filter: FILTER });
    expect(result.current.history.operations).toHaveLength(30);
    await act(() => result.current.history.loadMore());
    expect(read).toHaveBeenCalledTimes(4);
    expect(result.current.history.operations).toHaveLength(31);
    expect(result.current.history.hasMore).toBe(false);
  });

  it("keeps a filter's older pages across a switch to another and back", async () => {
    read
      .mockResolvedValueOnce(NEWEST)
      .mockResolvedValueOnce(OLDER)
      .mockResolvedValueOnce(NEWEST)
      .mockResolvedValueOnce(OLDER);
    const { result, rerender } = renderHistory();
    await waitFor(() => expect(result.current.history.operations).toHaveLength(30));
    await act(() => result.current.history.loadMore());

    rerender({ filter: RESERVE });
    await waitFor(() => expect(result.current.history.operations).toHaveLength(30));
    await act(() => result.current.history.loadMore());

    rerender({ filter: FILTER });
    expect(result.current.history.operations).toHaveLength(31);
    expect(result.current.history.hasMore).toBe(false);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("leaves the next filter's first read alone when the last one's older page lands", async () => {
    const older = Promise.withResolvers<OperationsPage>();
    const first = Promise.withResolvers<OperationsPage>();
    read
      .mockResolvedValueOnce(NEWEST)
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(first.promise);
    const { result, rerender } = renderHistory();
    await waitFor(() => expect(result.current.history.operations).toHaveLength(30));

    let loading: Promise<void> | undefined;
    act(() => {
      loading = result.current.history.loadMore();
    });
    rerender({ filter: RESERVE });
    await act(async () => {
      older.resolve(OLDER);
      await loading;
    });
    await act(async () => {
      first.resolve(OLDER);
    });
    await waitFor(() =>
      expect(idsOf(result.current.history.operations)).toEqual(["deposit-older"])
    );
    expect(result.current.history.isLoading).toBe(false);
  });
});

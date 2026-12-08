// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { SWRConfig, useSWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { DASHBOARD_SWR_CONFIG } from "@/lib/dashboard-swr-config";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { testEarnOperation } from "@/test/earn-operations";
import type { EarnMovementHistoryFilter } from "./earn-movement-list";
import { isEarnFilteredMovementKey } from "./earn-query-key";
import { useEarnMovementHistory } from "./use-earn-movement-reads";

type OperationsPage = Awaited<ReturnType<typeof earnDashboardClient.operations>>;

const FILTER: EarnMovementHistoryFilter = { status: "movement", strategyId: "treasury" };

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

let read: MockInstance<typeof earnDashboardClient.operations>;

/** The filtered history under the dashboard's SWR config, with the read stamp's refresh. */
function renderHistory() {
  const cache = new Map();
  return renderHook(
    () => {
      const { mutate } = useSWRConfig();
      return {
        history: useEarnMovementHistory(FILTER),
        refresh: () => mutate(isEarnFilteredMovementKey),
      };
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => cache }}>{children}</SWRConfig>
      ),
    }
  );
}

beforeEach(() => {
  read = vi.spyOn(earnDashboardClient, "operations");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useEarnMovementHistory paging", () => {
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
});

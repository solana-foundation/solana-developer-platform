// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEPOSIT_SYNC_POLL_MS,
  DEPOSIT_SYNC_SLOW_POLL_MS,
  DEPOSIT_SYNC_WATCH_MS,
  useDepositSyncSWR,
} from "./deposit-sync-watch";

function wrapper({ children }: { children: ReactNode }) {
  return (
    <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}>
      {children}
    </SWRConfig>
  );
}

const updating = { depositSync: { status: "updating" as const, syncedAt: null } };
const current = { depositSync: { status: "current" as const, syncedAt: null } };

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useDepositSyncSWR", () => {
  // Home re-reads balances every 30 s: a timer restarted on each render would never reach a
  // minute. The cadence here sits above the hook's 1 s dedupe window.
  it("keeps its usual cadence through re-renders faster than it", async () => {
    const fetcher = vi.fn(async () => current);
    const { rerender } = renderHook(() => useDepositSyncSWR("steady", fetcher, 1_200), { wrapper });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));

    const renders = setInterval(() => act(() => rerender()), 100);
    try {
      await waitFor(() => expect(fetcher.mock.calls.length).toBeGreaterThanOrEqual(3), {
        timeout: 6_000,
      });
    } finally {
      clearInterval(renders);
    }
  });

  // The Transactions page polls nothing on its own: past the watch, an update still in progress
  // reads slowly, so the page learns when it ends instead of saying "updating" for good.
  it("watches an update every few seconds, then reads it slowly past the watch", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fetcher = vi.fn(async () => updating);
    renderHook(() => useDepositSyncSWR("watch", fetcher, 0).data, { wrapper });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));

    await act(() => vi.advanceTimersByTimeAsync(3 * DEPOSIT_SYNC_POLL_MS + 100));
    expect(fetcher.mock.calls.length).toBeGreaterThanOrEqual(3);

    await act(() => vi.advanceTimersByTimeAsync(DEPOSIT_SYNC_WATCH_MS));
    const atEnd = fetcher.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(DEPOSIT_SYNC_SLOW_POLL_MS - DEPOSIT_SYNC_POLL_MS));
    expect(fetcher.mock.calls.length).toBeLessThanOrEqual(atEnd + 1);
    await act(() => vi.advanceTimersByTimeAsync(2 * DEPOSIT_SYNC_SLOW_POLL_MS));
    expect(fetcher.mock.calls.length).toBeGreaterThanOrEqual(atEnd + 2);
  });

  // A later page, or Home's volume beside Recent activity, leaves the watch to another read.
  it("keeps its usual cadence through an update when it does not watch", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fetcher = vi.fn(async () => updating);
    renderHook(() => useDepositSyncSWR("unwatched", fetcher, 0, {}, false).data, { wrapper });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));

    await act(() =>
      vi.advanceTimersByTimeAsync(DEPOSIT_SYNC_WATCH_MS + 2 * DEPOSIT_SYNC_SLOW_POLL_MS)
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

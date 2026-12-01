// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as activityData from "@/app/(session)/dashboard/[projectId]/wallets/wallet-activity.data";
import * as balancesData from "@/app/(session)/dashboard/[projectId]/wallets/wallet-balances.data";
import { MONEY_REFRESH_MS } from "@/lib/dashboard-read-cadence";
import { DashboardSWRCache } from "@/test/swr";
import { useWalletActivity } from "./use-wallet-activity";
import { useWalletBalances } from "./use-wallet-balances";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("reads the balance and the activity again together at the wallet page's cadence", async () => {
  vi.useFakeTimers();
  const balances = vi.spyOn(balancesData, "fetchWalletBalance").mockResolvedValue([]);
  const activity = vi.spyOn(activityData, "fetchWalletActivity").mockResolvedValue({
    activityRows: [],
    activityError: null,
    activityNotice: null,
    hasMore: false,
  });
  const reads = () => [balances.mock.calls.length, activity.mock.calls.length];
  renderHook(
    () => {
      useWalletBalances("wallet_one");
      useWalletActivity("wallet_one");
    },
    { wrapper: DashboardSWRCache }
  );
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(reads()).toEqual([1, 1]);

  await act(() => vi.advanceTimersByTimeAsync(MONEY_REFRESH_MS));
  expect(reads()).toEqual([2, 2]);

  await act(() => vi.advanceTimersByTimeAsync(MONEY_REFRESH_MS));
  expect(reads()).toEqual([3, 3]);
});

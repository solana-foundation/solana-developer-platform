// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { custodyQueryKeys } from "@/app/(session)/dashboard/[projectId]/wallets/custody-query-key";
import { DashboardSWRCache } from "@/test/swr";
import { useDashboardRead } from "./dashboard-read";

const WALLET_ONE = custodyQueryKeys.walletBalances({ walletId: "wallet_one" });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useDashboardRead", () => {
  it("is loading until the first read answers, then ready with what it read", async () => {
    const answer = Promise.withResolvers<string>();
    const { result } = renderHook(() => useDashboardRead(WALLET_ONE, () => answer.promise, {}), {
      wrapper: DashboardSWRCache,
    });

    expect(result.current).toMatchObject({ status: "loading" });
    answer.resolve("held");
    await waitFor(() =>
      expect(result.current).toMatchObject({ status: "ready", data: "held", refreshError: null })
    );
  });

  it("reports a read that has never answered and failed as an error", async () => {
    const failure = new Error("unavailable");
    const { result } = renderHook(
      () => useDashboardRead<string>(WALLET_ONE, () => Promise.reject(failure), {}),
      { wrapper: DashboardSWRCache }
    );

    await waitFor(() => expect(result.current).toMatchObject({ status: "error", error: failure }));
  });

  it("reads again on refresh, once while a read is in flight, and again once it lands", async () => {
    const retry = Promise.withResolvers<string>();
    const read = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockReturnValueOnce(retry.promise)
      .mockResolvedValueOnce("read again");
    const { result } = renderHook(() => useDashboardRead(WALLET_ONE, read, {}), {
      wrapper: DashboardSWRCache,
    });
    await waitFor(() =>
      expect(result.current).toMatchObject({ status: "error", validating: false })
    );

    act(() => result.current.refresh());
    expect(result.current).toMatchObject({ status: "error", validating: true });
    act(() => result.current.refresh());

    expect(read).toHaveBeenCalledTimes(2);
    retry.resolve("held");
    await waitFor(() =>
      expect(result.current).toMatchObject({ status: "ready", data: "held", validating: false })
    );
    act(() => result.current.refresh());
    await waitFor(() => expect(result.current).toMatchObject({ data: "read again" }));
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("dates every read that answers from when it started, and keeps the data and its date through a failed refresh", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const first = Promise.withResolvers<string>();
    const failure = new Error("refresh failed");
    const read = vi
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce("second")
      .mockRejectedValueOnce(failure);
    const { result } = renderHook(() => useDashboardRead(WALLET_ONE, read, {}), {
      wrapper: DashboardSWRCache,
    });
    now.mockReturnValue(1_500);
    first.resolve("first");
    await waitFor(() =>
      expect(result.current).toMatchObject({ status: "ready", data: "first", readAt: 1_000 })
    );

    now.mockReturnValue(2_000);
    act(() => result.current.refresh());
    await waitFor(() =>
      expect(result.current).toMatchObject({ data: "second", readAt: 2_000, refreshError: null })
    );

    now.mockReturnValue(3_000);
    act(() => result.current.refresh());
    await waitFor(() =>
      expect(result.current).toMatchObject({
        status: "ready",
        data: "second",
        readAt: 2_000,
        refreshError: failure,
        validating: false,
      })
    );
  });

  // The dashboard's SWR defaults keep previous data; another wallet's figure must never show.
  it("starts from loading when the key moves to another subject", async () => {
    const { result, rerender } = renderHook(
      ({ walletId }: { walletId: string }) =>
        useDashboardRead(
          custodyQueryKeys.walletBalances({ walletId }),
          () =>
            walletId === "wallet_one" ? Promise.resolve("held") : new Promise<string>(() => {}),
          {}
        ),
      { wrapper: DashboardSWRCache, initialProps: { walletId: "wallet_one" } }
    );
    await waitFor(() => expect(result.current).toMatchObject({ status: "ready", data: "held" }));

    rerender({ walletId: "wallet_two" });

    expect(result.current).toMatchObject({ status: "loading" });
  });
});

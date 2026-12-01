// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useSWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import { custodyQueryKeys } from "@/app/(session)/dashboard/[projectId]/wallets/custody-query-key";
import { DashboardSWRCache } from "@/test/swr";
import { useDashboardRead } from "./dashboard-read";

const WALLET_ONE = custodyQueryKeys.walletBalances({ walletId: "wallet_one" });

afterEach(() => {
  cleanup();
});

describe("useDashboardRead", () => {
  it("is loading until the first read answers, then ready with what it read", async () => {
    const answer = Promise.withResolvers<string>();
    const { result } = renderHook(() => useDashboardRead(WALLET_ONE, () => answer.promise, {}), {
      wrapper: DashboardSWRCache,
    });

    expect(result.current).toEqual({ status: "loading" });
    answer.resolve("held");
    await waitFor(() =>
      expect(result.current).toEqual({ status: "ready", data: "held", refreshError: null })
    );
  });

  it("reports a read that has never answered and failed as an error", async () => {
    const failure = new Error("unavailable");
    const { result } = renderHook(
      () => useDashboardRead<string>(WALLET_ONE, () => Promise.reject(failure), {}),
      { wrapper: DashboardSWRCache }
    );

    await waitFor(() => expect(result.current).toEqual({ status: "error", error: failure }));
  });

  it("keeps the last data through a failed refresh and reports the failure beside it", async () => {
    const failure = new Error("refresh failed");
    const read = vi
      .fn<() => Promise<string>>(() => Promise.reject(failure))
      .mockResolvedValueOnce("held");
    const { result } = renderHook(
      () => ({ read: useDashboardRead(WALLET_ONE, read, {}), swr: useSWRConfig() }),
      { wrapper: DashboardSWRCache }
    );
    await waitFor(() => expect(result.current.read.status).toBe("ready"));

    await act(() => result.current.swr.mutate(WALLET_ONE));

    expect(result.current.read).toEqual({ status: "ready", data: "held", refreshError: failure });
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
    await waitFor(() =>
      expect(result.current).toEqual({ status: "ready", data: "held", refreshError: null })
    );

    rerender({ walletId: "wallet_two" });

    expect(result.current).toEqual({ status: "loading" });
  });
});

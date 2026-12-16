// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DASHBOARD_SWR_CONFIG } from "@/lib/dashboard-swr-config";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { useEarnDepositEligibility } from "./use-earn-deposit-eligibility";

vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useOptionalDashboardWorkspace: () => ({ selectedProjectId: "project" }),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function freshCache() {
  const cache = new Map();
  return ({ children }: { children: ReactNode }) => (
    <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => cache }}>{children}</SWRConfig>
  );
}

describe("deposit eligibility polling", () => {
  it("keeps known swaps visible but blocks swap review during a failed poll", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fetch = vi
      .spyOn(earnDashboardClient, "depositEligibility")
      .mockResolvedValueOnce({ eligible: true, swapMints: ["usdt"] })
      .mockRejectedValueOnce(new Error("Unavailable"))
      .mockRejectedValueOnce(new Error("Still unavailable"))
      .mockResolvedValue({ eligible: true, swapMints: ["usdt"] });
    const strategy = {
      id: "strategy",
      capabilities: { deposit: true, withdraw: true, depositEligibilityOnboarding: null },
    };
    const { result, rerender } = renderHook(
      (reviewing: boolean) => useEarnDepositEligibility(strategy, "wallet", ["usdt"], reviewing),
      { initialProps: false, wrapper: freshCache() }
    );
    await act(async () => {});
    expect(result.current.swapMints).toEqual(["usdt"]);
    rerender(true);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(fetch).toHaveBeenCalledOnce();
    expect(result.current.swapMints).toEqual(["usdt"]);
    rerender(false);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result.current.swapMints).toEqual(["usdt"]);
    expect(result.current.confirmedSwapMints).toEqual([]);
    expect(result.current.reviewAllowed).toBe(true);
    // Let both failures back off without a focus event or a manual refresh.
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(fetch.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(result.current.confirmedSwapMints).toEqual(["usdt"]);
  });

  it("retains approval while rechecking the same wallet and blocks the next revoked verdict", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fetch = vi
      .spyOn(earnDashboardClient, "depositEligibility")
      .mockResolvedValueOnce({ eligible: true });
    const strategy = {
      id: "strategy",
      capabilities: {
        deposit: true,
        withdraw: true,
        depositEligibilityOnboarding: { label: "Issuer", url: "https://issuer.example" },
      },
    };
    const { result } = renderHook(() => useEarnDepositEligibility(strategy, "wallet"), {
      wrapper: freshCache(),
    });
    expect(result.current.status).toBe("checking");
    await act(async () => {});
    expect(result.current.status).toBe("approved");
    const pending = Promise.withResolvers<{ eligible: boolean }>();
    fetch.mockReturnValueOnce(pending.promise);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result.current.status).toBe("approved");
    await act(async () => pending.resolve({ eligible: false }));
    expect(result.current.status).toBe("not_approved");
  });
});

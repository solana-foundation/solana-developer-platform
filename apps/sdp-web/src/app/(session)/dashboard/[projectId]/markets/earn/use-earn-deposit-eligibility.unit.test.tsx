// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DASHBOARD_SWR_CONFIG } from "@/lib/dashboard-swr-config";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import {
  EARN_DEPOSIT_ELIGIBILITY_REFRESH_MS,
  useEarnDepositEligibility,
} from "./use-earn-deposit-eligibility";

vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useOptionalDashboardWorkspace: () => ({ selectedProjectId: "project" }),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("deposit eligibility polling", () => {
  it("retains approval while rechecking the same wallet and blocks the next revoked verdict", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fetch = vi
      .spyOn(earnDashboardClient, "depositEligibility")
      .mockResolvedValueOnce({ eligible: true });
    const cache = new Map();
    const strategy = {
      id: "strategy",
      capabilities: {
        deposit: true,
        withdraw: true,
        depositEligibilityOnboarding: { label: "Issuer", url: "https://issuer.example" },
      },
    };
    const wrapper = ({ children }: { children: ReactNode }) => (
      <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => cache }}>{children}</SWRConfig>
    );
    const { result } = renderHook(() => useEarnDepositEligibility(strategy, "wallet"), { wrapper });
    expect(result.current.status).toBe("checking");
    await act(async () => {});
    expect(result.current.status).toBe("approved");
    const pending = Promise.withResolvers<{ eligible: boolean }>();
    fetch.mockReturnValueOnce(pending.promise);
    await act(async () => vi.advanceTimersByTimeAsync(EARN_DEPOSIT_ELIGIBILITY_REFRESH_MS));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result.current.status).toBe("approved");
    await act(async () => pending.resolve({ eligible: false }));
    expect(result.current.status).toBe("not_approved");
  });
});

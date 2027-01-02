import { afterEach, describe, expect, it, vi } from "vitest";
import * as connectionPage from "@/lib/custody-connection-page.server";
import EarnStrategyRecordPage from "./page";

// A signed-in request, so every read the page starts reaches the API.
vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ orgId: "org_test", getToken: async () => "session-token" }),
}));
vi.mock("next/headers", () => import("@/test/next-headers"));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Earn strategy record page", () => {
  it("is ready before the API answers anything, since a withdrawal opens here", async () => {
    vi.stubEnv("SDP_API_BASE_URL", "https://api.sdp.test");
    const api = vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise(() => {}));
    const page = await EarnStrategyRecordPage({
      params: Promise.resolve({ strategyId: "strategy-steakhouse" }),
    });
    expect(page.props.strategyId).toBe("strategy-steakhouse");
    await vi.waitFor(() => expect(api).toHaveBeenCalled());
  });

  it("hands the record its strategy and the Fireblocks gate", async () => {
    const gate = Promise.resolve(true);
    vi.spyOn(connectionPage, "custodyConnectionPageOpens").mockReturnValue(gate);
    const page = await EarnStrategyRecordPage({
      params: Promise.resolve({ strategyId: "strategy%3Asteakhouse" }),
    });
    expect(page.props).toEqual({
      canImportFireblocksPromise: gate,
      strategyId: "strategy:steakhouse",
    });
    expect(connectionPage.custodyConnectionPageOpens).toHaveBeenCalledExactlyOnceWith("fireblocks");
  });

  it("takes a malformed escape as written", async () => {
    vi.spyOn(connectionPage, "custodyConnectionPageOpens").mockResolvedValue(false);
    const page = await EarnStrategyRecordPage({ params: Promise.resolve({ strategyId: "100%" }) });
    expect(page.props.strategyId).toBe("100%");
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as providerAccess from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-provider-access.server";
import * as connectionPage from "@/lib/custody-connection-page.server";
import EarnStrategyRecordPage from "./page";

const PROVIDER_ACCESS = { kamino: { entitled: true, configured: true, enabled: true } };

beforeEach(() => {
  vi.spyOn(providerAccess, "loadEarnProviderAccess").mockResolvedValue(PROVIDER_ACCESS);
  vi.spyOn(connectionPage, "custodyConnectionPageOpens").mockResolvedValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("Earn strategy record page", () => {
  it("hands the record its strategy, provider access and the Fireblocks import gate", async () => {
    const page = await EarnStrategyRecordPage({
      params: Promise.resolve({ strategyId: "strategy%3Asteakhouse" }),
    });
    expect(page.props).toEqual({
      canImportFireblocks: true,
      providerAccess: PROVIDER_ACCESS,
      strategyId: "strategy:steakhouse",
    });
    expect(connectionPage.custodyConnectionPageOpens).toHaveBeenCalledExactlyOnceWith("fireblocks");
  });

  it("takes a malformed escape as written", async () => {
    const page = await EarnStrategyRecordPage({ params: Promise.resolve({ strategyId: "100%" }) });
    expect(page.props.strategyId).toBe("100%");
  });
});

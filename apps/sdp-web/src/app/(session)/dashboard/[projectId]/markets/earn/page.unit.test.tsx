import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as connectionPage from "@/lib/custody-connection-page.server";
import { type StubSdpApiClient, stubSdpApiClient } from "@/test/sdp-api-client";
import * as providerAccess from "./earn-provider-access.server";
import EarnPage from "./page";

const activeKey = { status: "active", expiresAt: null, rotationDeadline: null };

let client: StubSdpApiClient;

beforeEach(() => {
  client = stubSdpApiClient();
  vi.spyOn(providerAccess, "loadEarnProviderAccess").mockResolvedValue(null);
  vi.spyOn(connectionPage, "custodyConnectionPageOpens").mockResolvedValue(false);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Earn page API key notice", () => {
  it.each([
    { grants: ["earn.execute"], expected: true },
    { grants: ["earn.read", "earn.execute"], expected: true },
    { grants: ["payments.execute"], expected: false },
    { grants: ["earn.read"], expected: false },
  ])("detects an active key with grants $grants", async ({ grants, expected }) => {
    client.fetch.mockResolvedValue({ apiKeys: [{ ...activeKey, grants }] });

    expect((await EarnPage()).props.hasEarnApiKey).toBe(expected);
  });

  it("ignores expired or rotated-out keys that still have Earn access", async () => {
    const key = { ...activeKey, grants: ["earn.execute"] };
    const past = "2021-01-01T00:00:00Z";
    client.fetch.mockResolvedValue({
      apiKeys: [
        { ...key, status: "expired" },
        { ...key, expiresAt: past },
        { ...key, rotationDeadline: past },
      ],
    });

    expect((await EarnPage()).props.hasEarnApiKey).toBe(false);
  });

  it("leaves key availability unknown after a failed read", async () => {
    client.fetch.mockRejectedValue(new Error("unavailable"));

    expect((await EarnPage()).props.hasEarnApiKey).toBeNull();
  });
});

describe("Earn page wallet import", () => {
  // A deposit opens on its strategy's record, whose page reads the gate (`[strategyId]/page`).
  it("reads no Fireblocks gate, since no tab opens a deposit", async () => {
    client.fetch.mockResolvedValue({ apiKeys: [] });
    expect((await EarnPage()).props).not.toHaveProperty("canImportFireblocks");
    expect(connectionPage.custodyConnectionPageOpens).not.toHaveBeenCalled();
  });
});

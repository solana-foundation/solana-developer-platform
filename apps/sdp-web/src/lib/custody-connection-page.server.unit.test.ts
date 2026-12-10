import type { SdpModule } from "@sdp/types/release-channels";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as providerAvailabilityServer from "@/lib/provider-availability.server";
import * as sdpApi from "@/lib/sdp-api";
import { PRODUCTION_PROJECT } from "@/test/projects";
import { projectProviderAvailability } from "@/test/provider-availability";
import { type StubSdpApiClient, stubSdpApiClient } from "@/test/sdp-api-client";

const mocks = vi.hoisted(() => ({
  auth: vi.fn<() => Promise<{ orgId: string | null }>>(),
  inChannel: vi.fn<(module: SdpModule) => boolean>(),
}));
// The signed-in Organization, the one ambient input the gate reads from Clerk.
vi.mock("@clerk/nextjs/server", () => ({ auth: mocks.auth }));
vi.mock("next/headers", () => import("@/test/next-headers"));
vi.mock(import("@/flags/release-channel"), async (importOriginal) => ({
  ...(await importOriginal()),
  isModuleInDeploymentReleaseChannel: mocks.inChannel,
}));

import {
  custodyConnectionPageGate,
  custodyConnectionPageOpens,
} from "./custody-connection-page.server";

const memberRole = vi.fn<typeof sdpApi.requestMemberRole>();
const fetchAvailability =
  vi.fn<typeof providerAvailabilityServer.fetchProjectProviderAvailability>();
let client: StubSdpApiClient;

function availability(modes: ("byok" | "managed")[]) {
  return projectProviderAvailability({
    project: PRODUCTION_PROJECT,
    custody: [{ provider: "fireblocks", modes }],
    connected: [],
    compliance: [],
    ramps: [],
    earn: [],
    rpc: [],
  });
}

beforeEach(() => {
  mocks.auth.mockReset().mockResolvedValue({ orgId: "org_test" });
  mocks.inChannel.mockReset().mockReturnValue(true);
  memberRole.mockReset().mockResolvedValue("admin");
  fetchAvailability.mockReset().mockResolvedValue(availability(["byok"]));
  client = stubSdpApiClient();
  vi.spyOn(sdpApi, "requestMemberRole").mockImplementation(memberRole);
  vi.spyOn(providerAvailabilityServer, "fetchProjectProviderAvailability").mockImplementation(
    fetchAvailability
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("custodyConnectionPageGate", () => {
  it("opens for a custody manager whose project may set the provider up in BYOK", async () => {
    await expect(custodyConnectionPageGate("fireblocks")).resolves.toEqual({
      open: true,
      provider: "fireblocks",
    });
    expect(fetchAvailability).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ fetch: expect.any(Function) }),
      undefined
    );
    expect(client.fetch).not.toHaveBeenCalled();
  });

  it.each(["local", "turnkey", "not-a-provider"])(
    "finds no connections page for %s, before any read",
    async (provider) => {
      await expect(custodyConnectionPageGate(provider)).resolves.toEqual({
        open: false,
        reason: "not_found",
      });
      expect(mocks.auth).not.toHaveBeenCalled();
      expect(fetchAvailability).not.toHaveBeenCalled();
    }
  );

  it("finds none where the deployment's channel doesn't run custody", async () => {
    mocks.inChannel.mockImplementation((module) => module !== "custody");
    await expect(custodyConnectionPageGate("fireblocks")).resolves.toEqual({
      open: false,
      reason: "not_found",
    });
    expect(mocks.auth).not.toHaveBeenCalled();
  });

  it("sends a request with no organization to sign in, before reading its role", async () => {
    mocks.auth.mockResolvedValue({ orgId: null });
    await expect(custodyConnectionPageGate("fireblocks")).resolves.toEqual({
      open: false,
      reason: "signed_out",
    });
    expect(memberRole).not.toHaveBeenCalled();
  });

  it("refuses a member who can't manage custody, before the availability read", async () => {
    memberRole.mockResolvedValue("member");
    await expect(custodyConnectionPageGate("fireblocks")).resolves.toEqual({
      open: false,
      reason: "not_permitted",
    });
    expect(fetchAvailability).not.toHaveBeenCalled();
  });

  it("finds none for a project that may use the provider only as managed custody", async () => {
    fetchAvailability.mockResolvedValue(availability(["managed"]));
    await expect(custodyConnectionPageGate("fireblocks")).resolves.toEqual({
      open: false,
      reason: "not_found",
    });
  });
});

describe("custodyConnectionPageOpens", () => {
  it("shows the link only where the page opens, bounding the read it waits on", async () => {
    await expect(custodyConnectionPageOpens("fireblocks")).resolves.toBe(true);
    expect(fetchAvailability.mock.calls[0]?.[1]).toBeInstanceOf(AbortSignal);
    memberRole.mockResolvedValue("member");
    await expect(custodyConnectionPageOpens("fireblocks")).resolves.toBe(false);
  });

  it("hides the link when a read fails, rather than failing the page that draws it", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    fetchAvailability.mockRejectedValue(new Error("SDP API request failed (503): unavailable"));
    await expect(custodyConnectionPageOpens("fireblocks")).resolves.toBe(false);
    expect(logged).toHaveBeenCalledOnce();
  });
});

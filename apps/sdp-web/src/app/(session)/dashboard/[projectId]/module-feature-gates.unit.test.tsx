import type { SdpModule } from "@sdp/types/release-channels";
import { afterEach, describe, expect, it, vi } from "vitest";

const flagMocks = vi.hoisted(() => ({
  earn: vi.fn(),
  issuance: vi.fn(),
}));
// Custody has no flag of its own: the release channel alone decides (HOO-1956).
const channelMocks = vi.hoisted(() => ({
  isModuleInDeploymentReleaseChannel: vi.fn<(module: SdpModule) => boolean>(),
}));
// Subscriptions asks the signed-in organization's private preview allowlist on stable.
const previewMocks = vi.hoisted(() => ({
  previewModules: [] as string[],
  reads: 0,
}));

vi.mock("@/flags", () => flagMocks);
vi.mock("@/flags/release-channel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/flags/release-channel")>()),
  ...channelMocks,
}));
// The request-scoped cache needs Next's request context; a test calls straight through.
vi.mock("flags/next", () => ({ dedupe: <T,>(fn: T) => fn }));
vi.mock("@/lib/sdp-auth", () => ({
  getSdpAuth: async () => ({ userId: "user_test", orgId: "org_test" }),
}));
vi.mock("@/lib/sdp-api", () => ({
  requestOnboardingStatus: async () => {
    previewMocks.reads += 1;
    return { organization: { settings: { previewModules: previewMocks.previewModules } } };
  },
}));
vi.mock("next/navigation", () => import("@/test/next-navigation"));

import IssuanceLayout from "./issuance/layout";
import EmbeddedYieldLayout from "./markets/embedded-yield/layout";
import SubscriptionsLayout from "./payments/subscriptions/layout";
import TokensLayout from "./tokens/layout";
import WalletsLayout from "./wallets/layout";

describe("dashboard module feature gates", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("404s every Wallets route when the release channel leaves Custody out", async () => {
    channelMocks.isModuleInDeploymentReleaseChannel.mockImplementation(
      (module) => module !== "custody"
    );

    await expect(WalletsLayout({ children: <div>Wallets</div> })).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("404s the wallet-derived Tokens route when the release channel leaves Custody out", async () => {
    channelMocks.isModuleInDeploymentReleaseChannel.mockImplementation(
      (module) => module !== "custody"
    );

    await expect(TokensLayout({ children: <div>Tokens</div> })).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("404s every Subscriptions route on stable for an organization with no preview", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "stable");
    previewMocks.previewModules = [];

    await expect(SubscriptionsLayout({ children: <div>Subscriptions</div> })).rejects.toThrow(
      "NEXT_NOT_FOUND"
    );
  });

  it("renders Subscriptions where the release channel runs it, without reading the allowlist", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "beta");
    previewMocks.reads = 0;

    await expect(SubscriptionsLayout({ children: <div>Subscriptions</div> })).resolves.toBeTruthy();
    expect(previewMocks.reads).toBe(0);
  });

  it("renders Subscriptions on stable for an organization whose preview names it", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "stable");
    previewMocks.previewModules = ["subscriptions"];

    await expect(SubscriptionsLayout({ children: <div>Subscriptions</div> })).resolves.toBeTruthy();
  });

  it("404s Subscriptions on stable for an organization whose preview does not name it", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "stable");
    previewMocks.previewModules = ["earn"];

    await expect(SubscriptionsLayout({ children: <div>Subscriptions</div> })).rejects.toThrow(
      "NEXT_NOT_FOUND"
    );
  });

  it("404s every Issuance route when Issuance is disabled", async () => {
    flagMocks.issuance.mockResolvedValue(false);

    await expect(IssuanceLayout({ children: <div>Issuance</div> })).rejects.toThrow(
      "NEXT_NOT_FOUND"
    );
  });

  it("404s every Embedded Yield route when Earn is disabled", async () => {
    flagMocks.earn.mockResolvedValue(false);

    await expect(EmbeddedYieldLayout({ children: <div>Earn</div> })).rejects.toThrow(
      "NEXT_NOT_FOUND"
    );
  });
});

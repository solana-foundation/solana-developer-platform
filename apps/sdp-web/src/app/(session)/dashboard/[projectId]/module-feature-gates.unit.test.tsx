import type { SdpModule } from "@sdp/types/release-channels";
import { afterEach, describe, expect, it, vi } from "vitest";

// Module gates: the release channel and the organization's private preview allowlist decide.
const moduleMocks = vi.hoisted(() => ({
  earn: vi.fn(),
  issuance: vi.fn(),
}));
// Custody has no flag of its own: the release channel alone decides (HOO-1956).
const channelMocks = vi.hoisted(() => ({
  isModuleInDeploymentReleaseChannel: vi.fn<(module: SdpModule) => boolean>(),
}));

vi.mock("@/flags/modules", () => moduleMocks);
vi.mock("@/flags/release-channel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/flags/release-channel")>()),
  ...channelMocks,
}));
vi.mock("next/navigation", () => import("@/test/next-navigation"));

import IssuanceLayout from "./issuance/layout";
import EarnLayout from "./markets/earn/layout";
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

  // The private preview's allowlist cases are in flags/organization-preview.unit.test.ts.
  it("renders Subscriptions where the release channel runs it", async () => {
    vi.stubEnv("SDP_RELEASE_CHANNEL", "beta");

    await expect(SubscriptionsLayout({ children: <div>Subscriptions</div> })).resolves.toBeTruthy();
  });

  it("404s every Issuance route when the organization may not use Issuance", async () => {
    moduleMocks.issuance.mockResolvedValue(false);

    await expect(IssuanceLayout({ children: <div>Issuance</div> })).rejects.toThrow(
      "NEXT_NOT_FOUND"
    );
  });

  it("404s the Earn page, every tab included, when the organization may not use Earn", async () => {
    moduleMocks.earn.mockResolvedValue(false);

    await expect(EarnLayout({ children: <div>Earn</div> })).rejects.toThrow("NEXT_NOT_FOUND");
  });
});

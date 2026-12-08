import type { SdpModule } from "@sdp/types/release-channels";
import { describe, expect, it, vi } from "vitest";

const flagMocks = vi.hoisted(() => ({
  issuance: vi.fn(),
}));
// Markets, Earn and DvP have no flag: the organization's module access alone decides.
const accessMocks = vi.hoisted(() => ({
  isModuleOpenToSignedInOrganization: vi.fn<(module: SdpModule) => Promise<boolean>>(),
}));
// Custody has no flag of its own: the release channel alone decides (HOO-1956).
const channelMocks = vi.hoisted(() => ({
  isModuleInDeploymentReleaseChannel: vi.fn<(module: SdpModule) => boolean>(),
}));

vi.mock("@/flags", () => flagMocks);
vi.mock("@/flags/release-channel", () => channelMocks);
vi.mock("@/flags/organization-preview", () => accessMocks);
vi.mock("next/navigation", () => import("@/test/next-navigation"));

import IssuanceLayout from "./issuance/layout";
import EarnLayout from "./markets/earn/layout";
import TokensLayout from "./tokens/layout";
import WalletsLayout from "./wallets/layout";

describe("dashboard module feature gates", () => {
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

  it("404s every Issuance route when Issuance is disabled", async () => {
    flagMocks.issuance.mockResolvedValue(false);

    await expect(IssuanceLayout({ children: <div>Issuance</div> })).rejects.toThrow(
      "NEXT_NOT_FOUND"
    );
  });

  it("404s the Earn page, every tab included, when the organization may not use Earn", async () => {
    accessMocks.isModuleOpenToSignedInOrganization.mockImplementation(
      async (module) => module !== "earn"
    );

    await expect(EarnLayout({ children: <div>Earn</div> })).rejects.toThrow("NEXT_NOT_FOUND");
  });
});

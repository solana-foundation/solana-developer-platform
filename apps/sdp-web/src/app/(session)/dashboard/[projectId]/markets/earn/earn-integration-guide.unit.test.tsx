// @vitest-environment jsdom

import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { UNPUBLISHED_EARN_STRATEGY_FACTS } from "@sdp/types/earn-strategy-facts";
import { earnStrategyParticipation } from "@sdp/types/provider-access";
import type { SdpReleaseChannel } from "@sdp/types/release-channels";
import type { OrganizationRole } from "@sdp/types/roles";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import { resolveDashboardAccess } from "@/lib/dashboard-access";
import * as earnData from "./earn-data";
import { EarnIntegrationGuide } from "./earn-integration-guide";

const strategy: EarnCoreStrategy = {
  ...earnStrategyParticipation("kamino"),
  ...UNPUBLISHED_EARN_STRATEGY_FACTS,
  id: "strategy-growth",
  provider: "kamino",
  providerReference: "vault",
  name: "Growth",
  sourceKind: "defi",
  depositMints: [WELL_KNOWN_TOKENS.USDC.mints.devnet.address],
  shareMint: "share",
  apyType: "variable",
  currentApy: "0.12",
  liquidityTerm: "instant",
  status: "active",
  depositSlippage: null,
  withdrawalSlippage: null,
  hostCluster: "devnet",
  fundable: true,
  feeSponsored: false,
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  capabilities: { deposit: true, withdraw: true, depositEligibilityOnboarding: null },
  rate: {
    value: "0.062",
    observedAt: "2026-12-08T12:00:00.000Z",
    measure: "apy",
    basis: "provider_reported",
    source: { provider: "kamino", providerReference: "vault" },
  },
};

const strategies: EarnCoreStrategy[] = [
  {
    ...strategy,
    id: "strategy-closed",
    name: "Always first",
    capabilities: { deposit: false, withdraw: true, depositEligibilityOnboarding: null },
  },
  strategy,
  { ...strategy, id: "strategy-core", name: "Core", rate: { ...strategy.rate, value: "0.081" } },
];

const mocks = vi.hoisted<{ role: OrganizationRole; releaseChannel: SdpReleaseChannel }>(() => ({
  role: "admin",
  releaseChannel: "beta",
}));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
// The real module's other exports stay, so a token mark's optional workspace read finds none.
vi.mock("@/contexts/dashboard-workspace-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/dashboard-workspace-context")>()),
  useDashboardWorkspace: () => ({
    sdpEnvironment: "sandbox",
    flags: { releaseChannel: mocks.releaseChannel },
    dashboardAccess: resolveDashboardAccess(mocks.role),
  }),
}));
beforeEach(() => {
  vi.spyOn(earnData, "useEarnStrategies").mockReturnValue({
    strategies,
    error: undefined,
    isLoading: false,
    refresh: vi.fn(),
  });
});

function renderEmbed(strategyId: string | null = null, hasEarnApiKey: boolean | null = true) {
  const embed = (selectedId: string | null) => (
    <EnglishTestI18n>
      <EarnIntegrationGuide
        apiBaseUrl="https://api.example.test"
        hasEarnApiKey={hasEarnApiKey}
        providerAccess={{ kamino: { entitled: true, configured: true, enabled: true } }}
        strategyId={selectedId}
      />
    </EnglishTestI18n>
  );
  const view = render(embed(strategyId));
  return { rerenderForStrategy: (id: string) => view.rerender(embed(id)) };
}

afterEach(() => {
  cleanup();
  mocks.role = "admin";
  mocks.releaseChannel = "beta";
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Earn Embed", () => {
  it("uses the observed APY in Terms and the preview, and keeps example actions inert", async () => {
    const user = userEvent.setup();
    renderEmbed("strategy-growth");

    expect(screen.getAllByText(/6\.2%/)).toHaveLength(3);
    expect(screen.getByText(/Observed Dec 8, 2026/)).toBeTruthy();
    expect(screen.getByText("Instant")).toBeTruthy();
    expect(screen.getByText("Kamino")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Start earning" }).getAttribute("aria-disabled")
    ).toBe("true");

    await user.click(screen.getByRole("radio", { name: "After deposit" }));
    expect(screen.getByText("$1,004.95")).toBeTruthy();
    expect(
      screen.getByText("$4.95 estimated over 30 days at 6.2% APY. Rates can change.")
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add more" }).getAttribute("aria-disabled")).toBe(
      "true"
    );
    expect(screen.getByRole("button", { name: "Withdraw" }).getAttribute("aria-disabled")).toBe(
      "true"
    );
  });

  it("names no unit in the preview for a strategy with no deposit token", async () => {
    const user = userEvent.setup();
    vi.spyOn(earnData, "useEarnStrategies").mockReturnValue({
      strategies: [{ ...strategy, depositMints: [] }],
      error: undefined,
      isLoading: false,
      refresh: vi.fn(),
    });
    renderEmbed("strategy-growth");

    await user.click(screen.getByRole("radio", { name: "After deposit" }));
    expect(screen.getByText("1,004.95")).toBeTruthy();
    expect(
      screen.getByText("4.95 estimated over 30 days at 6.2% APY. Rates can change.")
    ).toBeTruthy();
  });

  it("sorts the shelf, explains unavailable deposits, and follows a new deep link", async () => {
    const user = userEvent.setup();
    const { rerenderForStrategy } = renderEmbed();

    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Core" }).checked).toBe(true);
    await user.click(screen.getByRole("combobox", { name: "Strategy" }));
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "Core8.1%",
      "Growth6.2%",
      "Always first6.2%",
    ]);
    await user.click(screen.getByRole("option", { name: /Always first/ }));
    expect(screen.getByText("This strategy isn't taking deposits.")).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Core" }).checked).toBe(true);
    expect(
      within(screen.getByRole("group", { name: "Strategy ID" })).getByText("strategy-closed")
    ).toBeTruthy();

    rerenderForStrategy("strategy-growth");

    expect(
      within(screen.getByRole("group", { name: "Strategy ID" })).getByText("strategy-growth")
    ).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Growth" }).checked).toBe(true);
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Core" }).checked).toBe(false);
  });

  it("copies only checked strategies, the deployment guide URL and the key instruction", async () => {
    const user = userEvent.setup();
    vi.stubEnv("NEXT_PUBLIC_SDP_DOCS_URL", "https://docs.example.test/docs/");
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    renderEmbed("strategy-growth");
    const handoff = within(
      screen.getByRole("group", { name: "Choose strategies to include in the message." })
    );
    expect(handoff.getByRole<HTMLInputElement>("checkbox", { name: "Growth" }).checked).toBe(true);
    await user.click(handoff.getByRole("checkbox", { name: "Growth" }));
    expect(screen.getByRole("button", { name: "Copy message" }).hasAttribute("disabled")).toBe(
      true
    );
    await user.click(handoff.getByRole("checkbox", { name: "Core" }));
    await user.click(screen.getByRole("button", { name: "Copy message" }));

    expect(write).toHaveBeenCalledWith(
      "Core (strategyId: strategy-core)\nhttps://docs.example.test/docs/guides/embedded-yield\n" +
        "In API Keys, create a key with Earn Execute access."
    );
    expect(screen.getByRole("link", { name: "Read the full docs" }).getAttribute("href")).toBe(
      "https://docs.example.test/docs/guides/embedded-yield"
    );
    expect(screen.getByRole("link", { name: "Open the example app" }).getAttribute("href")).toMatch(
      /\/tree\/main\/examples\/embedded-yield-bank$/
    );
    expect(
      screen.getByRole("link", { name: "Invite your developer to SDP" }).getAttribute("href")
    ).toBe("/dashboard/prj_test_sandbox/settings?tab=members");
  });

  it("omits the unpublished guide from both the footer and copied message on stable", async () => {
    mocks.releaseChannel = "stable";
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    renderEmbed("strategy-growth");

    expect(screen.queryByRole("link", { name: "Read the full docs" })).toBeNull();
    expect(screen.getByRole("link", { name: "Open the example app" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Copy message" }));
    expect(write).toHaveBeenCalledWith(
      "Growth (strategyId: strategy-growth)\nIn API Keys, create a key with Earn Execute access."
    );
  });

  it("selects the whole shelf and clears the message from the same control", async () => {
    const user = userEvent.setup();
    renderEmbed("strategy-growth");
    const all = screen.getByRole<HTMLInputElement>("checkbox", { name: /All strategies/ });
    expect(all.indeterminate).toBe(true);
    await user.click(all);
    expect(screen.getByText("3 of 3")).toBeTruthy();
    expect(screen.getByText(/Always first \(strategyId: strategy-closed\)/)).toBeTruthy();
    await user.click(all);
    expect(screen.getByText("Tick a strategy to add it here.")).toBeTruthy();
  });

  it("links key managers to project key creation when the project has no active Earn key", () => {
    renderEmbed(null, false);
    expect(screen.getByRole("link", { name: "Create an API key" }).getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/api-keys/new"
    );
  });

  it("keeps the integration reference visible to viewers while hiding management links", () => {
    mocks.role = "viewer";
    renderEmbed(null, false);
    expect(screen.queryByRole("link", { name: "Create an API key" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Invite your developer to SDP" })).toBeNull();
    expect(screen.getByText(/Your backend uses an API key with Earn Execute access/)).toBeTruthy();
    expect(
      screen.getByText(
        "Connects the customer’s wallet, shows the terms and asks the wallet to sign."
      )
    ).toBeTruthy();
  });

  it("keeps only the active copyable request on screen", async () => {
    const user = userEvent.setup();
    renderEmbed("strategy-growth");
    const code = within(screen.getByRole("group", { name: "Your server sends" }));
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    expect(code.getAllByRole("radio")).toHaveLength(3);
    for (const [tab, path] of [
      ["Deposits", "/v1/earn/deposit"],
      ["Balances", "/v1/earn/positions?ownerAddress="],
      ["Withdrawals", "/v1/earn/withdraw"],
    ] as const) {
      await user.click(code.getByRole("radio", { name: tab }));
      expect(screen.getByRole("figure").textContent).toContain(path);
      await user.click(screen.getByRole("button", { name: "Copy Code" }));
      expect(write).toHaveBeenLastCalledWith(expect.stringContaining(path));
    }
  });
});

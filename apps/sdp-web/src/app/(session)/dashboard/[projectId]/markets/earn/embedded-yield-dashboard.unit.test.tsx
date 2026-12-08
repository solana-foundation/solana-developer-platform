// @vitest-environment jsdom

import { sumDecimalAmounts } from "@sdp/payments/decimal";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { EarnCorePositionSummary, EarnCoreStrategy } from "@sdp/types/earn-core";
import { earnStrategyParticipation } from "@sdp/types/provider-access";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardHeaderTabsTrailingContext } from "@/components/dashboard-header-tabs-context";
import { EnglishI18n } from "@/test/i18n";
import { stubMatchMedia } from "@/test/media-queries";
import { stubResizeObserver } from "@/test/resize-observer";
import * as earnData from "./earn-data";
import { EmbeddedYieldDashboard } from "./embedded-yield-dashboard";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const ambient = vi.hoisted(() => ({ environment: "sandbox" as SdpEnvironment }));
vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useDashboardWorkspace: () => ({ sdpEnvironment: ambient.environment }),
}));

const USDC = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const READ_AT = Date.parse("2026-12-08T12:00:00Z");
const INTEGRATION = "/dashboard/markets/earn?tab=integration";
const SHARED_ADDRESS = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const SECOND_ADDRESS = "7wypbXVTaH34BPxTPJhab11GjCFfpALd9PUtZtaEgoQ8";
const refresh = vi.fn(async () => {});
type StrategyTotal = EarnCorePositionSummary["totalsByStrategy"][number];

function strategyDefinition(): EarnCoreStrategy {
  return {
    ...earnStrategyParticipation("kamino"),
    id: "strategy_1",
    provider: "kamino",
    providerReference: "core",
    name: "Core USDC",
    sourceKind: "defi",
    depositMints: [USDC],
    apyType: "variable",
    liquidityTerm: "delayed",
    redemptionDelayDays: 3,
    status: "active",
    depositSlippage: null,
    withdrawalSlippage: null,
    hostCluster: "devnet",
    fundable: true,
    feeSponsored: false,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    rate: {
      value: null,
      measure: "apy",
      basis: "provider_reported",
      observedAt: null,
      source: { provider: "kamino", providerReference: "core" },
    },
    capabilities: { deposit: true, withdraw: true },
    termsUrl: "https://kamino.com/terms",
  };
}

function snapshot(
  input: readonly {
    ref: string;
    label: string;
    wallets: readonly { address: string; value?: string }[];
  }[]
): EarnCorePositionSummary {
  const tokens = (values: readonly (string | undefined)[], walletCount: number) => {
    const known = values.filter((value) => value !== undefined);
    const unavailablePositionCount = values.length - known.length;
    return {
      tokenMint: USDC,
      walletCount,
      positionCount: values.length,
      unavailablePositionCount,
      tokenValue: unavailablePositionCount === 0 ? sumDecimalAmounts(known) : undefined,
      costBasis: null,
      earned: null,
    };
  };
  const totalsByStrategy = input.map(({ ref, label, wallets }): StrategyTotal => {
    const ownerAddresses = [...new Set(wallets.map((wallet) => wallet.address))];
    return {
      provider: "kamino",
      providerReference: ref,
      label,
      walletCount: ownerAddresses.length,
      positionCount: wallets.length,
      ownerAddresses,
      totalsByToken: [
        tokens(
          wallets.map((wallet) => wallet.value),
          ownerAddresses.length
        ),
      ],
      positions: wallets.map((wallet, index) => ({
        id: `${ref}-${index}`,
        ownerAddress: wallet.address,
        provider: "kamino",
        providerReference: ref,
        label,
        tokenMint: USDC,
        shareMint: "share-mint",
        createdAt: null,
        closedAt: null,
        tokenValue: wallet.value,
      })),
    };
  });
  const wallets = input.flatMap((item) => item.wallets);
  const walletCount = new Set(wallets.map((wallet) => wallet.address)).size;
  const total = tokens(
    wallets.map((wallet) => wallet.value),
    walletCount
  );
  return {
    costBasisCoverage: "unknown",
    unknownCostBasisPositionCount: wallets.length,
    walletCount,
    positionCount: wallets.length,
    unavailablePositionCount: total.unavailablePositionCount,
    totalsByStrategy,
    totalsByToken: wallets.length ? [total] : [],
  };
}

let tabRow: HTMLDivElement;

beforeEach(() => {
  stubMatchMedia();
  stubResizeObserver();
  ambient.environment = "sandbox";
  tabRow = document.createElement("div");
  document.body.append(tabRow);
  vi.spyOn(earnData, "useEarnStrategies").mockReturnValue({
    strategies: [strategyDefinition()],
    isLoading: false,
    error: undefined,
    refresh,
  });
});

afterEach(() => {
  cleanup();
  tabRow.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  refresh.mockClear();
});

function renderDashboard(summary: EarnCorePositionSummary | undefined, error?: Error) {
  vi.spyOn(earnData, "useEarnWalletPositionSummary").mockReturnValue({
    summary,
    error,
    isInitialLoading: false,
    readAt: summary ? READ_AT : undefined,
    refresh,
  });
  return render(
    <EnglishI18n>
      <DashboardHeaderTabsTrailingContext.Provider value={tabRow}>
        <EmbeddedYieldDashboard integrationHref={INTEGRATION} />
      </DashboardHeaderTabsTrailingContext.Provider>
    </EnglishI18n>
  );
}

function reading(label: string): string | undefined {
  return screen.getByText(label).closest("dt")?.nextElementSibling?.textContent ?? undefined;
}

function walletTable() {
  return within(screen.getByRole("table", { name: "By wallet" }));
}

function expandStrategy(name: string) {
  const trigger = screen.getByRole("button", { name: new RegExp(name) });
  fireEvent.click(trigger);
  return trigger;
}

describe("Earn Customers", () => {
  it("counts a wallet across strategies once and shows the sum of its positions", () => {
    renderDashboard(
      snapshot([
        { ref: "core", label: "Core USDC", wallets: [{ address: SHARED_ADDRESS, value: "5.91" }] },
        { ref: "plus", label: "Plus USDC", wallets: [{ address: SHARED_ADDRESS, value: "7.13" }] },
      ])
    );

    expect(reading("Customer wallets")).toBe("1");
    expect(reading("Open positions")).toBe("2");
    expect(reading("Held for customers")).toBe("$13.04");
    const cells = walletTable().getAllByRole("cell");
    expect(cells.slice(1).map((cell) => cell.textContent)).toEqual(["2", "2", "$13.04"]);
  });

  it("withholds an unread wallet and strategy's totals while keeping their counts", () => {
    renderDashboard(
      snapshot([
        {
          ref: "core",
          label: "Core USDC",
          wallets: [{ address: SHARED_ADDRESS, value: "5.91" }, { address: SECOND_ADDRESS }],
        },
        { ref: "plus", label: "Plus USDC", wallets: [{ address: SECOND_ADDRESS, value: "7.13" }] },
      ])
    );

    expect(reading("Held for customers")).toBe("Could not read");
    expect(reading("Customer wallets")).toBe("2");
    expect(walletTable().getAllByRole("row")).toHaveLength(3);
    const core = expandStrategy("Core USDC");
    expect(within(core).getByText("Could not read")).toBeTruthy();
    expect(screen.getByText("Some wallet values could not be read.")).toBeTruthy();
    const plus = expandStrategy("Plus USDC");
    expect(core.getAttribute("aria-expanded")).toBe("false");
    expect(plus.getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByText("Some wallet values could not be read.")).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "Breakdown" }));
    const legend = within(screen.getByRole("figure", { name: "Customer value by strategy" }));
    expect(legend.getAllByRole("listitem").map((row) => row.textContent)).toEqual([
      "Plus USDC$7.13100%",
      "Core USDCCould not read",
    ]);
  });

  it("opens the shared strategy details and verified terms from its expanded row", async () => {
    renderDashboard(
      snapshot([
        { ref: "core", label: "Core USDC", wallets: [{ address: SHARED_ADDRESS, value: "5.91" }] },
      ])
    );

    expandStrategy("Core USDC");
    fireEvent.click(screen.getByRole("button", { name: "Open the strategy" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("link", { name: "Provider terms" }).getAttribute("href")).toBe(
      "https://kamino.com/terms"
    );
  });

  it("jumps to filtered wallets, clears the search and resets pagination", () => {
    const addresses = Array.from({ length: 28 }, (_, index) => `Wallet${index + 100}6GiwEFCFx`);
    renderDashboard(
      snapshot([
        {
          ref: "core",
          label: "Core USDC",
          wallets: addresses.slice(0, 27).map((address, index) => ({
            address,
            value: String(index + 1),
          })),
        },
        { ref: "plus", label: "Plus USDC", wallets: [{ address: addresses[27], value: "50" }] },
      ])
    );
    expect(walletTable().getAllByRole("row")).toHaveLength(26);
    fireEvent.click(screen.getByRole("button", { name: /next page/i }));
    expect(walletTable().getAllByRole("row")).toHaveLength(4);

    const search = screen.getByRole("searchbox", { name: "Search wallet address" });
    fireEvent.change(search, { target: { value: addresses[27] } });
    expect(walletTable().getAllByRole("row")).toHaveLength(2);

    expandStrategy("Core USDC");
    expect(screen.getByText("Largest 5 of 27")).toBeTruthy();
    expect(
      screen.getAllByRole("button", { name: `Copy wallet address ${addresses[26]}` })
    ).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Show all 27" }));
    expect(document.activeElement?.textContent).toBe("By wallet");
    expect(walletTable().getAllByRole("row")).toHaveLength(26);
    expect(
      screen.queryByRole("button", { name: `Copy wallet address ${addresses[27]}` })
    ).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /next page/i }));
    expect(walletTable().getAllByRole("row")).toHaveLength(3);

    const searchAfterJump = screen.getByRole("searchbox", { name: "Search wallet address" });
    fireEvent.change(searchAfterJump, { target: { value: addresses[26] } });
    expect(walletTable().getAllByRole("row")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Show all 27" }));
    expect(document.activeElement?.textContent).toBe("By wallet");
    expect(walletTable().getAllByRole("row")).toHaveLength(26);
  });

  it.each([
    { env: "sandbox", title: "No customer positions in Sandbox" },
    { env: "production", title: "No customer positions yet" },
  ] as const)("gives a $env project with no positions one link to Embed", ({ env, title }) => {
    ambient.environment = env;
    renderDashboard(snapshot([]));

    expect(screen.getByText(title)).toBeTruthy();
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(screen.getByRole("link", { name: "Open Embed" }).getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/markets/earn?tab=integration"
    );
    expect(screen.queryByText("By wallet")).toBeNull();
  });

  it("filters by strategy and copies the full address of a matching wallet", async () => {
    stubMatchMedia((query) => query === "(width < 40rem)");
    const user = userEvent.setup();
    renderDashboard(
      snapshot([
        { ref: "core", label: "Core USDC", wallets: [{ address: SHARED_ADDRESS, value: "5.91" }] },
        { ref: "plus", label: "Plus USDC", wallets: [{ address: SECOND_ADDRESS, value: "7.13" }] },
      ])
    );

    await user.click(screen.getByRole("button", { name: "Filter" }));
    await user.click(screen.getByRole("menuitemradio", { name: "Plus USDC" }));
    expect(walletTable().getAllByRole("row")).toHaveLength(2);
    await user.click(
      walletTable().getByRole("button", { name: `Copy wallet address ${SECOND_ADDRESS}` })
    );
    await expect(navigator.clipboard.readText()).resolves.toBe(SECOND_ADDRESS);
  });

  it("keeps listed wallet addresses when a summary omits position details", () => {
    const summary = snapshot([
      { ref: "core", label: "Core USDC", wallets: [{ address: SHARED_ADDRESS, value: "5.91" }] },
    ]);
    const [strategy] = summary.totalsByStrategy;
    if (!strategy) throw new Error("Missing test strategy");
    strategy.positions = undefined;
    renderDashboard(summary);

    expect(reading("Customer wallets")).toBe("1");
    expect(
      walletTable().getByRole("button", { name: `Copy wallet address ${SHARED_ADDRESS}` })
    ).toBeTruthy();
    expect(walletTable().getByText("Could not read")).toBeTruthy();
    expect(
      screen.getByText("Some customer wallet details are missing. Refresh to try again.")
    ).toBeTruthy();
  });

  it("ports the last read time into the tab row and refreshes the summary", async () => {
    renderDashboard(snapshot([]), new Error("read failed"));

    await waitFor(() => {
      expect(tabRow.querySelector("time")?.dateTime).toBe("2026-12-08T12:00:00.000Z");
    });
    fireEvent.click(within(tabRow).getByRole("button", { name: "Refresh customer positions" }));
    expect(refresh).toHaveBeenCalledOnce();
    expect(
      screen.getByText("Could not refresh customer positions. Showing the last read.")
    ).toBeTruthy();
  });

  it("gives a failed first read the same refresh control", () => {
    renderDashboard(undefined, new Error("read failed"));

    expect(tabRow.querySelector("time")).toBeNull();
    expect(screen.getByText("Customer positions could not be loaded")).toBeTruthy();
    expect(within(tabRow).getByRole("button", { name: "Refresh customer positions" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open Embed" })).toBeNull();
  });
});

// @vitest-environment jsdom

import { sumDecimalAmounts } from "@sdp/payments/decimal";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { EarnCorePositionSummary, EarnCoreStrategy } from "@sdp/types/earn-core";
import { UNPUBLISHED_EARN_STRATEGY_FACTS } from "@sdp/types/earn-strategy-facts";
import type { Operation } from "@sdp/types/operations";
import { earnStrategyParticipation } from "@sdp/types/provider-access";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardHeaderTabsTrailingContext } from "@/components/dashboard-header-tabs-context";
import * as dashboard from "@/lib/dashboard-fetch";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { testCancellation } from "@/test/earn-operations";
import { EnglishI18n } from "@/test/i18n";
import { stubMatchMedia } from "@/test/media-queries";
import { stubResizeObserver } from "@/test/resize-observer";
import { FreshSWRCache } from "@/test/swr";
import { customerPortfolio } from "./earn-customers-data";
import * as earnData from "./earn-data";
import { EmbeddedYieldDashboard } from "./embedded-yield-dashboard";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const ambient = vi.hoisted(() => ({ role: "member", environment: "sandbox" as SdpEnvironment }));
// The real module's other exports stay, so a token mark's optional workspace read finds none.
vi.mock("@/contexts/dashboard-workspace-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/dashboard-workspace-context")>()),
  useDashboardWorkspace: () => ({
    sdpEnvironment: ambient.environment,
    dashboardAccess: { role: ambient.role },
  }),
}));

const USDC = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const EURC = WELL_KNOWN_TOKENS.EURC.mints["mainnet-beta"].address;
const PYUSD = WELL_KNOWN_TOKENS.PYUSD.mints["mainnet-beta"].address;
const READ_AT = Date.parse("2026-12-08T12:00:00Z");
const INTEGRATION = "/dashboard/markets/earn?tab=integration";
const SHARED_ADDRESS = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const SECOND_ADDRESS = "7wypbXVTaH34BPxTPJhab11GjCFfpALd9PUtZtaEgoQ8";
const HELD_EXCLUDES =
  "Includes funds deposited outside SDP. Excludes holdings in other currencies.";
const WALLET_DID_NOT_ANSWER =
  "This wallet did not answer the last read. Its value is withheld rather than counted as zero.";
const refresh = vi.fn(async () => {});
type StrategyTotal = EarnCorePositionSummary["totalsByStrategy"][number];

function strategyDefinition(): EarnCoreStrategy {
  return {
    ...earnStrategyParticipation("kamino"),
    ...UNPUBLISHED_EARN_STRATEGY_FACTS,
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
    capabilities: { deposit: true, withdraw: true, depositEligibilityOnboarding: null },
    termsUrl: "https://kamino.com/terms",
  };
}

function snapshot(
  input: readonly {
    ref: string;
    label: string;
    mint?: string;
    wallets: readonly { address: string; value?: string }[];
  }[]
): EarnCorePositionSummary {
  const tokens = (
    tokenMint: string,
    values: readonly (string | undefined)[],
    walletCount: number
  ) => {
    const known = values.filter((value) => value !== undefined);
    const unavailablePositionCount = values.length - known.length;
    return {
      tokenMint,
      walletCount,
      positionCount: values.length,
      unavailablePositionCount,
      tokenValue: unavailablePositionCount === 0 ? sumDecimalAmounts(known) : undefined,
      costBasis: null,
      earned: null,
    };
  };
  const totalsByStrategy = input.map(({ ref, label, mint = USDC, wallets }): StrategyTotal => {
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
          mint,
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
        tokenMint: mint,
        shareMint: "share-mint",
        createdAt: null,
        closedAt: null,
        tokenValue: wallet.value,
      })),
    };
  });
  const held = input.flatMap(({ mint = USDC, wallets }) =>
    wallets.map((wallet) => ({ ...wallet, mint }))
  );
  const totalsByToken = [...new Set(held.map((wallet) => wallet.mint))].map((mint) => {
    const inMint = held.filter((wallet) => wallet.mint === mint);
    return tokens(
      mint,
      inMint.map((wallet) => wallet.value),
      new Set(inMint.map((wallet) => wallet.address)).size
    );
  });
  return {
    costBasisCoverage: "unknown",
    unknownCostBasisPositionCount: held.length,
    walletCount: new Set(held.map((wallet) => wallet.address)).size,
    positionCount: held.length,
    unavailablePositionCount: held.filter((wallet) => wallet.value === undefined).length,
    totalsByStrategy,
    totalsByToken,
  };
}

let tabRow: HTMLDivElement;

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  stubMatchMedia();
  stubResizeObserver();
  ambient.role = "member";
  ambient.environment = "sandbox";
  tabRow = document.createElement("div");
  document.body.append(tabRow);
  vi.spyOn(earnData, "useEarnStrategies").mockReturnValue({
    strategies: [strategyDefinition()],
    isLoading: false,
    error: undefined,
    refresh,
  });
  // The period totals have their own suite (`customer-totals.unit.test.tsx`).
  vi.spyOn(earnData, "useEarnCustomerTotals").mockReturnValue({
    status: "loading",
    totals: undefined,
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
    <FreshSWRCache>
      <EnglishI18n>
        <DashboardHeaderTabsTrailingContext.Provider value={tabRow}>
          <EmbeddedYieldDashboard integrationHref={INTEGRATION} />
        </DashboardHeaderTabsTrailingContext.Provider>
      </EnglishI18n>
    </FreshSWRCache>
  );
}

function reading(label: string): string | undefined {
  const heading = screen.getByText(label);
  return (
    (heading.tagName === "H2" ? heading.nextElementSibling : heading.previousElementSibling)
      ?.textContent ?? undefined
  );
}

function walletTable() {
  return within(screen.getByRole("table", { name: "By wallet" }));
}

function expandStrategy(name: string) {
  const trigger = screen.getByRole("button", { name: new RegExp(name) });
  fireEvent.click(trigger);
  return trigger;
}

/** What an open strategy's row controls: its wallets and links. */
function strategyPanel(trigger: HTMLElement): HTMLElement {
  const panel = document.getElementById(trigger.getAttribute("aria-controls") ?? "");
  if (!panel) throw new Error("Missing strategy panel");
  return panel;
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
    expect(
      screen.getByRole("button", { name: /full balance in that strategy.*deposits outside SDP/ })
    ).toBeTruthy();
    expect(reading("Open positions")).toBe("2");
    expect(reading("Wallet holdings")).toBe("$13.04");
    expect(reading("est. APY")).toBe("—");
    expect(reading("Est. earnings")).toBe("—");
    expect(
      screen.getByRole("button", { name: "Includes funds deposited outside SDP." })
    ).toBeTruthy();
    // Strategies list the largest first.
    const plus = screen.getByRole("button", { name: /^Plus USDC/ });
    const core = screen.getByRole("button", { name: /^Core USDC/ });
    expect(plus.compareDocumentPosition(core) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(plus.textContent).toBe("Plus USDC1 wallet1 position$7.13 USDC");
    // A wallet names the strategy it holds the most in first.
    const cells = walletTable().getAllByRole("cell");
    expect(cells.slice(1).map((cell) => cell.textContent)).toEqual([
      "Plus USDC, Core USDC",
      "2",
      "$13.04",
    ]);
  });

  it("adds a wallet's stablecoins up as one dollar amount", () => {
    renderDashboard(
      snapshot([
        { ref: "core", label: "Core USDC", wallets: [{ address: SHARED_ADDRESS, value: "5.91" }] },
        {
          ref: "pay",
          label: "Pay PYUSD",
          mint: PYUSD,
          wallets: [{ address: SHARED_ADDRESS, value: "7.13" }],
        },
      ])
    );

    expect(reading("Wallet holdings")).toBe("$13.04");
    expect(walletTable().getAllByRole("cell").at(-1)?.textContent).toBe("$13.04");
  });

  it("names no token after a strategy's dollars when they add two stablecoins up", () => {
    const summary = snapshot([
      { ref: "core", label: "Core USDC", wallets: [{ address: SHARED_ADDRESS, value: "5.91" }] },
    ]);
    const { totalsByToken } = summary.totalsByStrategy[0];
    totalsByToken.push({ ...totalsByToken[0], tokenMint: PYUSD, tokenValue: "7.13" });
    renderDashboard(summary);
    expect(screen.getByRole("button", { name: /^Core USDC/ }).textContent).toMatch(/\$13\.04$/);
  });

  it("names a wallet's stablecoin where its strategy's mark draws another", () => {
    const summary = snapshot([
      {
        ref: "core",
        label: "Core USDC",
        wallets: [
          { address: SHARED_ADDRESS, value: "7.13" },
          { address: SECOND_ADDRESS, value: "5.91" },
        ],
      },
    ]);
    const other = summary.totalsByStrategy[0].positions?.[1];
    if (!other) throw new Error("missing position");
    other.tokenMint = PYUSD;
    renderDashboard(summary);

    const wallets = within(strategyPanel(expandStrategy("^Core USDC")));
    const column = (figure: string) => wallets.getByText(figure).parentElement?.textContent;
    expect(column("$7.13")).toBe("$7.13 USDC");
    expect(column("$5.91")).toBe("$5.91PYUSD");
    // The line a phone shows in the column's place, then what it speaks.
    expect(wallets.getByText("$7.13 value")).toBeTruthy();
    expect(wallets.getByText("$7.13 USDC value")).toBeTruthy();
    expect(wallets.getAllByText("$5.91 value · PYUSD")).toHaveLength(2);
  });

  it("states a non-dollar holding by its ticker and leaves it out of the dollar total", () => {
    renderDashboard(
      snapshot([
        { ref: "core", label: "Core USDC", wallets: [{ address: SHARED_ADDRESS, value: "5.91" }] },
        {
          ref: "euro",
          label: "Euro Yield",
          mint: EURC,
          wallets: [{ address: SHARED_ADDRESS, value: "0.004" }],
        },
      ])
    );

    expect(reading("Wallet holdings")).toBe("$5.91");
    expect(screen.getByRole("button", { name: HELD_EXCLUDES })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Euro Yield/ }).textContent).toBe(
      "Euro Yield1 wallet1 position<0.01 EURCNo\u00a0USD\u00a0price"
    );
    expect(walletTable().getAllByRole("cell").at(-1)?.textContent).toBe("$5.91, <0.01\u00a0EURC");

    fireEvent.click(screen.getByRole("radio", { name: "Breakdown" }));
    const legend = within(screen.getByRole("figure", { name: "Customer value by strategy" }));
    expect(legend.getAllByRole("listitem").map((row) => row.textContent)).toEqual([
      "Core USDC1 wallet · 1 position$5.91100.0%",
      "Euro Yield1 wallet · 1 position<0.01 EURC",
    ]);
    // The ring's total is Wallet holdings: its center and Core's row.
    expect(legend.getAllByText("$5.91")).toHaveLength(2);
  });

  it("previews a strategy's largest wallets in its own currency", () => {
    const wallets = ["3", "9", "1", "7", "5", "8"].map((value, index) => ({
      address: `Euro${index}Wallet6GiwEFCFx`,
      value,
    }));
    renderDashboard(snapshot([{ ref: "euro", label: "Euro Yield", mint: EURC, wallets }]));

    const trigger = expandStrategy("Euro Yield");
    const panel = document.getElementById(trigger.getAttribute("aria-controls") ?? "");
    if (!panel) throw new Error("Missing strategy panel");
    expect(within(panel).getByText("Largest 5 of 6")).toBeTruthy();
    expect(
      within(panel)
        .getAllByRole("button", { name: /^Copy wallet address/ })
        .map((button) => button.getAttribute("aria-label"))
    ).toEqual([1, 5, 3, 4, 0].map((index) => `Copy wallet address Euro${index}Wallet6GiwEFCFx`));
  });

  it("keeps the dollar total when only a position in another currency is unread", () => {
    renderDashboard(
      snapshot([
        { ref: "core", label: "Core USDC", wallets: [{ address: SHARED_ADDRESS, value: "5.91" }] },
        { ref: "euro", label: "Euro Yield", mint: EURC, wallets: [{ address: SECOND_ADDRESS }] },
      ])
    );

    expect(reading("Wallet holdings")).toBe("$5.91");
    expect(screen.getByRole("button", { name: HELD_EXCLUDES })).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: "Breakdown" }));
    const legend = within(screen.getByRole("figure", { name: "Customer value by strategy" }));
    expect(legend.getAllByText("$5.91")).toHaveLength(2);
    expect(legend.getAllByRole("listitem").at(-1)?.textContent).toBe(
      "Euro Yield1 wallet · 1 positionCould not read"
    );
  });

  it("draws no dollar total while nothing held is in dollars", () => {
    renderDashboard(
      snapshot([
        {
          ref: "euro",
          label: "Euro Yield",
          mint: EURC,
          wallets: [{ address: SHARED_ADDRESS, value: "4" }],
        },
      ])
    );

    expect(reading("Wallet holdings")).toBe("—");
    expect(
      screen.getByRole("button", {
        name: "A dollar total requires positions denominated in dollar stablecoins.",
      })
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: "Breakdown" }));
    const figure = screen.getByRole("figure", { name: "Customer value by strategy" });
    expect(figure.querySelector("svg")).toBeNull();
    expect(within(figure).getByRole("listitem").textContent).toBe(
      "Euro Yield1 wallet · 1 position4.00 EURC"
    );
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

    expect(reading("Wallet holdings")).toBe("Could not read");
    expect(reading("Customer wallets")).toBe("2");
    // The unread wallet sorts last.
    const rows = walletTable().getAllByRole("row");
    expect(rows).toHaveLength(3);
    expect(rows[1]?.textContent).toContain("$5.91");
    expect(rows[2]?.textContent).toContain("Could not read");
    const core = expandStrategy("Core USDC");
    expect(within(core).getByText("Could not read")).toBeTruthy();
    expect(screen.getByText(WALLET_DID_NOT_ANSWER)).toBeTruthy();
    expect(screen.queryByText("Some wallet values could not be read.")).toBeNull();
    const plus = expandStrategy("Plus USDC");
    expect(core.getAttribute("aria-expanded")).toBe("false");
    expect(plus.getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByText(WALLET_DID_NOT_ANSWER)).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "Breakdown" }));
    // No ring: Plus is not 100% of what is held, so each strategy states its amount.
    const figure = screen.getByRole("figure", { name: "Customer value by strategy" });
    expect(figure.querySelector("svg")).toBeNull();
    expect(
      within(figure)
        .getAllByRole("listitem")
        .map((row) => row.textContent)
    ).toEqual([
      "Plus USDC1 wallet · 1 position$7.13",
      "Core USDC2 wallets · 2 positionsCould not read",
    ]);
  });

  it("speaks a wallet's stablecoin in the open list's column and in a phone's line", () => {
    renderDashboard(
      snapshot([
        { ref: "core", label: "Core USDC", wallets: [{ address: SHARED_ADDRESS, value: "5.91" }] },
      ])
    );

    const panel = within(strategyPanel(expandStrategy("Core USDC")));
    expect(panel.getByText("$5.91").textContent).toBe("$5.91 USDC");
    expect(panel.getByText("$5.91 USDC value")).toBeTruthy();
    expect(panel.getByText("$5.91 value").getAttribute("aria-hidden")).toBe("true");
  });

  it("links an expanded strategy to its record", () => {
    renderDashboard(
      snapshot([
        { ref: "core", label: "Core USDC", wallets: [{ address: SHARED_ADDRESS, value: "5.91" }] },
      ])
    );

    expandStrategy("Core USDC");
    expect(screen.getByRole("link", { name: "Open the strategy" }).getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/markets/earn/strategy_1"
    );
    expect(screen.queryByRole("dialog")).toBeNull();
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

    const search = screen.getByRole("searchbox", {
      name: "Search customer wallet address or reference",
    });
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

    const searchAfterJump = screen.getByRole("searchbox", {
      name: "Search customer wallet address or reference",
    });
    fireEvent.change(searchAfterJump, { target: { value: addresses[26] } });
    expect(walletTable().getAllByRole("row")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Show all 27" }));
    expect(document.activeElement?.textContent).toBe("By wallet");
    expect(walletTable().getAllByRole("row")).toHaveLength(26);
  });

  it("restores the wallet search, strategy and page on browser Back and Back to customers", async () => {
    window.history.replaceState(null, "", "/?tab=customers&customers=all");
    vi.spyOn(earnDashboardClient, "operations").mockResolvedValue({
      operations: [],
      nextCursor: null,
    });
    const wallets = Array.from({ length: 26 }, (_, index) => ({
      address: `TargetWallet${index}`,
      value: String(index + 1),
    }));
    renderDashboard(
      snapshot([
        {
          ref: "core",
          label: "Core USDC",
          wallets: [...wallets, { address: "OtherWallet", value: "50" }],
        },
        { ref: "plus", label: "Plus USDC", wallets: [{ address: "TargetPlus", value: "50" }] },
      ])
    );
    expandStrategy("Core USDC");
    fireEvent.click(screen.getByRole("button", { name: "Show all 27" }));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Target" } });
    fireEvent.click(screen.getByRole("button", { name: /next page/i }));
    const wallet = () => walletTable().getByRole("button", { name: "TargetWallet0" });
    const expectList = async () => {
      expect(await screen.findByRole("searchbox")).toHaveProperty("value", "Target");
      expect(window.location.search).toBe("?tab=customers&customers=all");
      expect(walletTable().getAllByRole("row")).toHaveLength(2);
      expect(wallet()).toBeDefined();
    };
    fireEvent.click(wallet());
    expect(window.location.search).toBe("?tab=customers&customers=all&customer=TargetWallet0");
    window.history.back();
    await expectList();
    fireEvent.click(wallet());
    fireEvent.click(screen.getByRole("button", { name: "Back to customers" }));
    await expectList();
  });

  it.each([
    {
      env: "sandbox",
      title: "No customer positions in Sandbox",
      line: "After you prepare a test deposit on devnet, any balance the wallet holds in that strategy appears here.",
    },
    {
      env: "production",
      title: "No customer positions yet",
      line: "After you prepare a deposit for a customer wallet, any balance it holds in that strategy appears here.",
    },
  ] as const)(
    "gives a $env project with no positions one link to Embed",
    ({ env, title, line }) => {
      ambient.environment = env;
      renderDashboard(snapshot([]));

      expect(screen.getByText(title)).toBeTruthy();
      expect(screen.getByText(line)).toBeTruthy();
      const links = screen.getAllByRole("link");
      expect(links).toHaveLength(1);
      expect(screen.getByRole("link", { name: "Open Embed" }).getAttribute("href")).toBe(
        "/dashboard/prj_test_sandbox/markets/earn?tab=integration"
      );
      expect(screen.queryByText("By wallet")).toBeNull();
    }
  );

  it("filters by strategy and copies the full address of a matching wallet", async () => {
    // A phone: under the shell's 768px and the filter menu's 40rem.
    stubMatchMedia((query) => query === "(max-width: 767px)" || query === "(width < 40rem)");
    const user = userEvent.setup();
    renderDashboard(
      snapshot([
        { ref: "core", label: "Core USDC", wallets: [{ address: SHARED_ADDRESS, value: "5.91" }] },
        { ref: "plus", label: "Plus USDC", wallets: [{ address: SECOND_ADDRESS, value: "7.13" }] },
      ])
    );

    expect(
      screen
        .getByRole("searchbox", { name: "Search customer wallet address or reference" })
        .getAttribute("placeholder")
    ).toBe("Search");
    await user.click(screen.getByRole("button", { name: "Filter" }));
    await user.click(screen.getByRole("menuitemradio", { name: "Plus USDC" }));
    expect(walletTable().getAllByRole("row")).toHaveLength(2);
    await user.click(
      walletTable().getByRole("button", { name: `Copy wallet address ${SECOND_ADDRESS}` })
    );
    await expect(navigator.clipboard.readText()).resolves.toBe(SECOND_ADDRESS);
  });

  it("says a failed copy until the next press copies the address", async () => {
    const user = userEvent.setup();
    renderDashboard(
      snapshot([
        { ref: "core", label: "Core USDC", wallets: [{ address: SHARED_ADDRESS, value: "5.91" }] },
      ])
    );
    const copy = () =>
      walletTable().getByRole("button", { name: `Copy wallet address ${SHARED_ADDRESS}` });
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("Denied"));

    await user.click(copy());
    expect(walletTable().getByRole("status").textContent).toBe(
      "Could not copy the wallet address."
    );
    expect(copy().getAttribute("title")).toBe("Could not copy the wallet address.");

    await user.click(copy());
    expect(walletTable().getByRole("status").textContent).toBe("Wallet address copied.");
    expect(copy().getAttribute("title")).toBeNull();
    await expect(navigator.clipboard.readText()).resolves.toBe(SHARED_ADDRESS);
  });

  it("says when no wallet matches and clears only the search from there", async () => {
    const user = userEvent.setup();
    renderDashboard(
      snapshot([
        { ref: "core", label: "Core USDC", wallets: [{ address: SHARED_ADDRESS, value: "5.91" }] },
        { ref: "plus", label: "Plus USDC", wallets: [{ address: SECOND_ADDRESS, value: "7.13" }] },
      ])
    );

    const search = screen.getByRole("searchbox", {
      name: "Search customer wallet address or reference",
    });
    expect(search.getAttribute("placeholder")).toBe("Address or reference");
    await user.click(screen.getByRole("button", { name: "Filter" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Strategy/ }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Plus USDC" }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    fireEvent.change(search, { target: { value: "nope" } });
    expect(screen.getByText("Nothing matches")).toBeTruthy();
    expect(screen.queryByRole("table", { name: "By wallet" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Clear the search" }));
    expect(search).toHaveProperty("value", "");
    // The strategy filter stays: only Plus USDC's wallet lists.
    expect(walletTable().getAllByRole("row")).toHaveLength(2);
    expect(
      walletTable().getByRole("button", { name: `Copy wallet address ${SECOND_ADDRESS}` })
    ).toBeTruthy();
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
    fireEvent.click(within(tabRow).getByRole("button", { name: "Read customer positions again" }));
    expect(refresh).toHaveBeenCalledOnce();
    expect(
      screen.getByText("Could not refresh customer positions. Showing the last read.")
    ).toBeTruthy();
  });

  it("offers a retry when the first read fails", () => {
    renderDashboard(undefined, new Error("read failed"));

    expect(tabRow.querySelector("time")).toBeNull();
    const failure = within(screen.getByRole("alert"));
    expect(failure.getByText("Couldn’t load Earn")).toBeTruthy();
    expect(
      failure.getByText("Customer positions could not be read. Nothing was changed.")
    ).toBeTruthy();
    fireEvent.click(failure.getByRole("button", { name: "Try again" }));
    expect(refresh).toHaveBeenCalledOnce();
    expect(
      within(tabRow).getByRole("button", { name: "Read customer positions again" })
    ).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open Embed" })).toBeNull();
  });
});

function closedSnapshot() {
  const summary = snapshot([]);
  const mint = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
  summary.customerHistory = {
    references: { [SHARED_ADDRESS]: "customer_12345" },
    positions: ["Steakhouse", "Veda"].map((label, i) => ({
      id: label,
      provider: i ? "veda" : "kamino",
      providerReference: label,
      ownerAddress: SHARED_ADDRESS,
      tokenMint: mint,
      label,
      deposits: i ? "2" : "3",
      withdrawals: i ? "1.999998" : "3",
      earned: i ? "-0.000002" : "0",
      pending: false,
      firstActivity: "2026-09-02T10:00:00.000Z",
      lastActivity: "2026-09-02T13:00:00.000Z",
    })),
  };
  return summary;
}

function customerOperations(): Operation[] {
  const mint = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
  const source = { ownerAddress: SHARED_ADDRESS };
  return ["3", "1.999998", "2", "3"].map((value, i): Operation => {
    const strategyId = i === 0 || i === 3 ? "Steakhouse" : "Veda";
    const at = `2026-09-02T1${3 - i}:00:00.000Z`;
    const intent: Operation["intent"] =
      i < 2
        ? { kind: "earn.withdraw", positionId: strategyId, amount: { kind: "all" } }
        : { kind: "earn.deposit", source, strategyId, amount: { mint, value } };
    return {
      id: `op_${i}`,
      kind: intent.kind,
      intent,
      status: "completed",
      environment: "sandbox",
      actionId: "action",
      version: 1,
      nextAction: null,
      terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
      buildRef: null,
      resourceRef: { kind: "earn.movement", id: `movement_${i}` },
      result: {
        positionId: strategyId,
        strategyId,
        source,
        signature: `signature_${i}`,
        settledAmount: { mint, value },
        settlementOutcome: "delivered",
      },
      canCancel: false,
      cancelRequestedAt: null,
      error: null,
      createdAt: at,
      updatedAt: at,
    };
  });
}

it("shows Activity outcomes beside legacy movements, one row per withdrawal", async () => {
  const [paid, cancelled, expired, unsigned] = customerOperations();
  if (!cancelled.result) throw new Error("missing withdrawal result");
  cancelled.status = "cancelled";
  cancelled.result.settlementOutcome = "cancelled";
  const cancellation = testCancellation(cancelled, { status: "completed" });
  expired.status = "failed";
  expired.error = { code: "TRANSACTION_EXPIRED", message: "The signed transaction expired" };
  expired.result = null;
  unsigned.status = "prepared";
  unsigned.resourceRef = null;
  unsigned.result = null;
  vi.spyOn(earnDashboardClient, "operations").mockResolvedValue({
    operations: [paid, cancellation, cancelled, expired, unsigned],
    legacyMovements: [
      {
        id: "legacy-withdrawal",
        createdAt: "2026-09-02T12:30:00.000Z",
        positionId: "Steakhouse",
        mint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
        direction: "withdrawal",
        status: "finalized",
        settled: "4.5",
      },
    ],
    nextCursor: null,
  });
  renderDashboard(closedSnapshot());
  fireEvent.click(screen.getByRole("radio", { name: "Closed" }));
  fireEvent.click(
    walletTable().getByRole("button", { name: `customer_12345 (${SHARED_ADDRESS})` })
  );
  expect(await screen.findByText("Cancelled")).toBeDefined();
  expect(screen.getByText("Withdrawn")).toBeDefined();
  expect(screen.getByText("Expired")).toBeDefined();
  // A movement from before operations reads like the others: signed, in dollars.
  expect(screen.getByText("+$4.50 USDC")).toBeDefined();
  // Neither an unsigned preparation nor the operation that cancelled a withdrawal is a row.
  expect(
    screen.getAllByText(/^((cancel-)?op_\d|legacy-withdrawal)$/).map((row) => row.textContent)
  ).toEqual([paid.id, "legacy-withdrawal", cancelled.id, expired.id]);
});

it("shows activity before a customer's first settlement without offering to bind an ID", async () => {
  const operation = customerOperations()[3];
  operation.status = "failed";
  operation.result = null;
  vi.spyOn(earnDashboardClient, "operations").mockResolvedValue({
    operations: [operation],
    nextCursor: null,
  });
  window.history.replaceState(null, "", `/?tab=customers&customer=${SHARED_ADDRESS}&customers=all`);
  renderDashboard(snapshot([]));
  expect(await screen.findByRole("link", { name: "Deposit" })).toBeDefined();
  expect(screen.getByText(SHARED_ADDRESS)).toBeDefined();
  expect(screen.queryByRole("button", { name: "Add reference" })).toBeNull();
});

it("opens the same closed customer by reference under a strategy and in By wallet", async () => {
  const summary = closedSnapshot();
  if (!summary.customerHistory) throw new Error("missing history");
  summary.customerHistory.references[SHARED_ADDRESS] = "tide-wallet";
  vi.spyOn(earnDashboardClient, "operations").mockResolvedValue({
    operations: [],
    nextCursor: null,
  });
  renderDashboard(summary);
  fireEvent.click(screen.getByRole("radio", { name: "Closed" }));
  const strategy = screen.getByRole("button", { name: /Steakhouse/ });
  fireEvent.click(strategy);
  const listItem = strategy.closest("li");
  if (!listItem) throw new Error("missing strategy row");
  const preview = within(listItem);
  const name = `tide-wallet (${SHARED_ADDRESS})`;
  expect(walletTable().getByRole("button", { name })).toBeDefined();
  expect(
    preview.getByRole("button", { name: `Copy wallet address ${SHARED_ADDRESS}` })
  ).toBeDefined();
  fireEvent.click(preview.getByRole("button", { name }));
  await waitFor(() =>
    expect(new URLSearchParams(window.location.search).get("customer")).toBe(SHARED_ADDRESS)
  );
  expect(screen.getByText(/tide-wallet/)).toBeDefined();
});

it("keeps a fully exited customer and pages its owner-specific operations", async () => {
  const operations = vi
    .spyOn(earnDashboardClient, "operations")
    .mockResolvedValueOnce({ operations: customerOperations(), nextCursor: "next" })
    .mockResolvedValue({ operations: [], nextCursor: null });
  renderDashboard(closedSnapshot());
  fireEvent.click(screen.getByRole("radio", { name: "Closed" }));
  expect(reading("Customer wallets")).toBe("1");
  expect(reading("Est. earnings")).toBe("≈$0.00");
  expect(
    screen.getByRole("button", {
      name: /Estimated lifetime earnings from SDP deposits are −\$0\.000002, including closed positions\./,
    })
  ).toBeDefined();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "CUSTOMER_12345" } });
  expect(walletTable().getByText("customer_12345")).toBeDefined();
  fireEvent.click(screen.getAllByRole("button", { name: `customer_12345 (${SHARED_ADDRESS})` })[0]);
  expect(reading("est. APY")).toBe("—");
  expect(screen.getByText("$4.99")).toBeDefined();
  expect(reading("Est. earnings")).toBe("≈$0.00");
  expect(
    screen.getByRole("button", {
      name: /Estimated lifetime earnings from SDP deposits are −\$0\.000002, including closed positions\./,
    })
  ).toBeDefined();
  expect(screen.getByText(/customer_12345/)).toBeDefined();
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /next page/i }).hasAttribute("disabled")).toBe(false)
  );
  expect(screen.getAllByRole("link", { name: "Withdrawal" })).toHaveLength(2);
  expect(screen.getAllByRole("link", { name: "Deposit" })).toHaveLength(2);
  expect(screen.getByText("+$1.99 USDC")).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: /next page/i }));
  await waitFor(() =>
    expect(operations).toHaveBeenCalledWith({
      ownerAddress: SHARED_ADDRESS,
      includeLegacy: "true",
      cursor: "next",
      limit: 25,
    })
  );
  fireEvent.click(screen.getByRole("button", { name: "Back to customers" }));
  expect(reading("Customer wallets")).toBe("1");
});

it.each([
  ["0.000002", "≈$0.00", "+$0.000002"],
  ["-0.031234", "−$0.03", "−$0.031234"],
  ["0", "$0.00", "$0.00"],
])("matches the Strategies summary and exact hint for %s in earnings", (earned, shown, exact) => {
  const summary = closedSnapshot();
  if (!summary.customerHistory) throw new Error("missing history");
  summary.customerHistory.positions[1].earned = earned;
  renderDashboard(summary);
  fireEvent.click(screen.getByRole("radio", { name: "Closed" }));
  expect(reading("Est. earnings")).toBe(shown);
  expect(
    screen
      .getByRole("button", { name: /Estimated lifetime earnings from SDP deposits are/ })
      .getAttribute("aria-label")
  ).toContain(
    `Estimated lifetime earnings from SDP deposits are ${exact}, including closed positions.`
  );
});

it("writes an empty holding in its strategy's token, and a wallet's across them in dollars", () => {
  const summary = closedSnapshot();
  if (!summary.customerHistory) throw new Error("missing history");
  summary.customerHistory.positions[1].tokenMint = EURC;
  vi.spyOn(earnDashboardClient, "operations").mockResolvedValue({
    operations: [],
    nextCursor: null,
  });
  renderDashboard(summary);
  fireEvent.click(screen.getByRole("radio", { name: "Closed" }));

  expect(screen.getByRole("button", { name: /^Steakhouse/ }).textContent).toMatch(/\$0\.00 USDC$/);
  const euro = expandStrategy("^Veda");
  expect(euro.textContent).toMatch(/0\.00 EURCNo\u00a0USD\u00a0price$/);
  // The preview's column, and the line a phone shows and speaks in its place.
  const amounts = within(strategyPanel(euro)).getAllByText(/0\.00 EURC/);
  expect(amounts.map((amount) => amount.textContent?.replaceAll("\u00a0", " "))).toEqual([
    "0.00 EURC",
    "0.00 EURC value · No USD price",
    "0.00 EURC value · No USD price",
  ]);
  expect(walletTable().getAllByRole("cell").at(-1)?.textContent).toBe("$0.00");

  fireEvent.click(screen.getByRole("radio", { name: "Breakdown" }));
  const legend = within(screen.getByRole("figure", { name: "Customer value by strategy" }));
  expect(legend.getAllByRole("listitem").map((row) => row.textContent)).toEqual([
    "Steakhouse1 wallet · 0 positions$0.00",
    "Veda1 wallet · 0 positions0.00 EURC",
  ]);

  fireEvent.click(
    walletTable().getByRole("button", { name: `customer_12345 (${SHARED_ADDRESS})` })
  );
  expect(reading("In strategies")).toBe("$0.00");
  const row = (name: RegExp) => screen.getByText(name).closest("li");
  expect(row(/^Veda/)?.textContent).toBe("Veda · Closed0.00 EURCNo\u00a0USD\u00a0price");
  // Each row's mark names the token its amount is in.
  const mark = (name: RegExp) => row(name)?.querySelector("img")?.getAttribute("src");
  expect(mark(/^Steakhouse/)).toContain("usdc");
  expect(mark(/^Veda/)).toContain("eurc");
});

it("keeps partial exits, pending payouts and re-entry out of Closed", () => {
  const history = closedSnapshot();
  expect(customerPortfolio(history, "active").walletCount).toBe(0);
  expect(customerPortfolio(history, "closed").strategies).toHaveLength(2);
  const live = snapshot([
    { ref: "Steakhouse", label: "Steakhouse", wallets: [{ address: SHARED_ADDRESS, value: "1" }] },
  ]);
  const reentered = { ...live, customerHistory: history.customerHistory };
  expect(customerPortfolio(reentered, "closed").walletCount).toBe(0);
  expect(customerPortfolio(reentered, "active").walletCount).toBe(1);
  for (const view of ["active", "all"] as const) {
    for (const row of customerPortfolio(reentered, view).strategies) {
      expect(row.wallets[0].reference).toBe("customer_12345");
    }
  }
  expect(customerPortfolio(reentered, "all").wallets[0].strategies).toHaveLength(2);
  if (!history.customerHistory) throw new Error("missing history");
  history.customerHistory.positions[0].pending = true;
  expect(customerPortfolio(history, "closed").walletCount).toBe(0);
  expect(customerPortfolio(history, "active").walletCount).toBe(1);
});

it("keeps settled flows for the same asset alongside a watch without a ledger", async () => {
  const summary = closedSnapshot();
  if (!summary.customerHistory) throw new Error("missing history");
  summary.customerHistory.positions.push({
    ...summary.customerHistory.positions[0],
    id: "watch-only",
    providerReference: "third-vault",
    label: "Other USDC",
    tracked: false,
    deposits: null,
    withdrawals: null,
    earned: null,
  });
  vi.spyOn(earnDashboardClient, "operations").mockResolvedValue({
    operations: [],
    nextCursor: null,
  });
  renderDashboard(summary);
  fireEvent.click(screen.getByRole("radio", { name: "All" }));
  fireEvent.click(screen.getAllByRole("button", { name: `customer_12345 (${SHARED_ADDRESS})` })[0]);
  expect(screen.getByText("$5.00")).toBeDefined();
  expect(screen.getByText("$4.99")).toBeDefined();
  expect(reading("Est. earnings")).toBe("—");
});

it("keeps sub-cent dollar and token earnings distinct in the summary and hint", () => {
  const summary = closedSnapshot();
  if (!summary.customerHistory) throw new Error("missing history");
  const first = summary.customerHistory.positions[0];
  first.tokenMint = WELL_KNOWN_TOKENS.SOL.mints.devnet.address;
  first.earned = "0.000001";
  renderDashboard(summary);
  fireEvent.click(screen.getByRole("radio", { name: "Closed" }));
  expect(reading("Est. earnings")).toBe("≈$0.00, ≈0.00\u00a0SOL");
  expect(screen.getByRole("button", { name: /−\$0\.000002, \+0\.000001\sSOL/ })).toBeDefined();
});

it("keeps currencies separate and never assumes a missing payout or basis is zero", async () => {
  const summary = closedSnapshot();
  if (!summary.customerHistory) throw new Error("missing history");
  const second = summary.customerHistory.positions[1];
  second.tokenMint = WELL_KNOWN_TOKENS.SOL.mints.devnet.address;
  second.earned = "2";
  second.pending = true;
  second.withdrawals = null;
  vi.spyOn(earnDashboardClient, "operations").mockResolvedValue({
    operations: [],
    nextCursor: null,
  });
  renderDashboard(summary);
  fireEvent.click(screen.getByRole("radio", { name: "All" }));
  fireEvent.click(screen.getAllByRole("button", { name: `customer_12345 (${SHARED_ADDRESS})` })[0]);
  expect(screen.getByText("$3.00, 2.00 SOL")).toBeDefined();
  expect(screen.getByText("$3.00, — SOL")).toBeDefined();
  expect(screen.getByText("$0.00, — SOL")).toBeDefined();
});

it("withholds old earnings when another position re-enters the same strategy, and includes older ledger records", async () => {
  const live = snapshot([
    {
      ref: "Steakhouse",
      label: "Steakhouse",
      mint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      wallets: [{ address: SHARED_ADDRESS, value: "6" }],
    },
  ]);
  live.customerHistory = closedSnapshot().customerHistory;
  vi.spyOn(earnDashboardClient, "operations").mockResolvedValue({
    operations: [],
    legacyMovements: [
      {
        id: "legacy-deposit",
        createdAt: "2026-08-12T10:00:00.000Z",
        positionId: "Steakhouse",
        mint: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
        direction: "deposit",
        status: "finalized",
        settled: "3",
      },
    ],
    nextCursor: null,
  });
  renderDashboard(live);
  fireEvent.click(screen.getAllByRole("button", { name: `customer_12345 (${SHARED_ADDRESS})` })[0]);
  expect(await screen.findByText("legacy-deposit")).toBeDefined();
  expect(screen.getByText("−$3.00 USDC")).toBeDefined();
  expect(reading("Est. earnings")).toBe("—");
  expect(screen.queryByRole("button", { name: /−\$0\.000002/ })).toBeNull();
  expect(screen.getByText("$5.00")).toBeDefined();
  expect(screen.getByText("$4.99")).toBeDefined();
});

function unassignedSnapshot() {
  const summary = closedSnapshot();
  if (!summary.customerHistory) throw new Error("missing history");
  summary.customerHistory.references = {};
  return summary;
}

it.each(["viewer", "admin"] as const)(
  "hides Add reference for %s when assigned or unauthorized",
  (role) => {
    ambient.role = role;
    const summary = closedSnapshot();
    if (!summary.customerHistory) throw new Error("missing history");
    if (role === "viewer") summary.customerHistory.references = {};
    vi.spyOn(earnDashboardClient, "operations").mockResolvedValue({
      operations: [],
      nextCursor: null,
    });
    renderDashboard(summary);
    fireEvent.click(screen.getByRole("radio", { name: "Closed" }));
    fireEvent.click(
      screen.getAllByRole("button", {
        name: role === "admin" ? `customer_12345 (${SHARED_ADDRESS})` : SHARED_ADDRESS,
      })[0]
    );
    if (role === "admin") expect(screen.getByText(/customer_12345/)).toBeDefined();
    expect(screen.queryByRole("button", { name: "Add reference" })).toBeNull();
  }
);

it("validates and saves a permanent reference only once", async () => {
  vi.spyOn(earnDashboardClient, "operations").mockResolvedValue({
    operations: [],
    nextCursor: null,
  });
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof dashboard.dashboardFetch>>>();
  const save = vi.spyOn(dashboard, "dashboardFetch").mockReturnValue(pending.promise);
  renderDashboard(unassignedSnapshot());
  fireEvent.click(screen.getByRole("radio", { name: "Closed" }));
  fireEvent.click(screen.getAllByRole("button", { name: SHARED_ADDRESS })[0]);
  fireEvent.click(screen.getByRole("button", { name: "Add reference" }));
  const input = screen.getByRole("textbox", { name: "Customer reference" });
  const submit = screen.getByRole("button", { name: "Save reference" });
  expect(submit.hasAttribute("disabled")).toBe(true);
  expect(submit.getAttribute("aria-busy")).not.toBe("true");
  fireEvent.change(input, { target: { value: "name@example.org" } });
  fireEvent.click(submit);
  expect(screen.getByRole("alert").textContent).toContain("1 to 128");
  expect(save).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "customer_2" } });
  fireEvent.click(submit);
  expect(save).toHaveBeenCalledWith("/api/dashboard/markets/earn/customer-reference", {
    method: "PUT",
    body: {
      ownerAddress: SHARED_ADDRESS,
      reference: "customer_2",
    },
  });
  const back = screen.getByRole("button", { name: "Back to customers" });
  expect(back.hasAttribute("disabled")).toBe(true);
  expect(submit.getAttribute("aria-disabled")).toBe("true");
  expect(submit.getAttribute("aria-busy")).toBe("true");
  fireEvent.click(submit);
  expect(save).toHaveBeenCalledTimes(1);
  fireEvent.click(back);
  expect(input.hasAttribute("disabled")).toBe(true);
  pending.resolve({ ok: true, status: 200, data: { data: { reference: "customer_2" } } });
  expect(await screen.findByText("Customer reference saved.")).toBeDefined();
  expect(back.hasAttribute("disabled")).toBe(false);
  expect(screen.getByText(/customer_2/)).toBeDefined();
  expect(screen.queryByRole("button", { name: "Add reference" })).toBeNull();
});

it.each([
  ["CONFLICT", /already has a reference/],
  ["IDEMPOTENCY_KEY_IN_FLIGHT", /Could not save/],
] as const)("explains a concurrent reference claim for %s", async (code, expected) => {
  vi.spyOn(earnDashboardClient, "operations").mockResolvedValue({
    operations: [],
    nextCursor: null,
  });
  vi.spyOn(dashboard, "dashboardFetch").mockResolvedValue({
    ok: false,
    status: 409,
    code,
    error: "conflict",
    body: null,
  });
  renderDashboard(unassignedSnapshot());
  fireEvent.click(screen.getByRole("radio", { name: "Closed" }));
  fireEvent.click(screen.getAllByRole("button", { name: SHARED_ADDRESS })[0]);
  fireEvent.click(screen.getByRole("button", { name: "Add reference" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Customer reference" }), {
    target: { value: "customer_2" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save reference" }));
  expect(await screen.findByText(expected)).toBeDefined();
  const retry = screen.getByRole("button", { name: "Save reference" });
  expect(retry.getAttribute("aria-busy")).not.toBe("true");
  expect(retry.hasAttribute("disabled")).toBe(false);
  expect(retry.getAttribute("aria-disabled")).not.toBe("true");
});

it("weights the selected wallets by current dollar holdings and keeps lifetime earnings separate", async () => {
  const summary = snapshot([
    {
      ref: "core",
      label: "Core",
      wallets: [
        { address: SHARED_ADDRESS, value: "3" },
        { address: SECOND_ADDRESS, value: "4" },
      ],
    },
    { ref: "plus", label: "Plus", wallets: [{ address: SHARED_ADDRESS, value: "1" }] },
  ]);
  const strategy = strategyDefinition();
  vi.spyOn(earnData, "useEarnStrategies").mockReturnValue({
    strategies: ["core", "plus"].map((ref, i) => ({
      ...strategy,
      id: ref,
      providerReference: ref,
      rate: { ...strategy.rate, value: i ? "0.08" : "0.04" },
    })),
    isLoading: false,
    error: undefined,
    refresh,
  });
  const ledger = closedSnapshot().customerHistory?.positions[0];
  if (!ledger) throw new Error("missing ledger");
  summary.customerHistory = {
    references: {},
    positions: summary.totalsByStrategy.flatMap((group) =>
      (group.positions ?? []).map((position) => ({
        ...ledger,
        id: position.id,
        ownerAddress: position.ownerAddress,
        tokenMint: position.tokenMint,
        providerReference: group.providerReference,
        label: group.label,
        earned: "0.01",
        deposits: position.tokenValue ?? null,
        withdrawals: "0.01",
      }))
    ),
  };
  vi.spyOn(earnDashboardClient, "operations").mockResolvedValue({
    operations: [],
    nextCursor: null,
  });
  renderDashboard(summary);
  expect(reading("est. APY")).toBe("4.5%");
  expect(reading("Est. earnings")).toBe("+$0.03");
  fireEvent.click(screen.getAllByRole("button", { name: SHARED_ADDRESS })[0]);
  expect(reading("est. APY")).toBe("5.0%");
  expect(reading("Est. earnings")).toBe("+$0.02");
  expect(screen.getByText("$4.00", { selector: "dd" })).toBeDefined();
  expect(screen.getByRole("button", { name: "Add reference" })).toBeDefined();
});

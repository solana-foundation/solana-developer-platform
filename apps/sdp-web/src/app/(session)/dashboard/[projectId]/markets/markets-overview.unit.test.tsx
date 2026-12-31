// @vitest-environment jsdom
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { UNKNOWN_EARN_STRATEGY_PARTICIPATION } from "@sdp/types/earn-participation";
import type { Operation } from "@sdp/types/operations";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EarnCustodyPosition } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-data";
import * as earnOperations from "@/lib/earn-operations";
import { testEarnOperation, testEarnOperationsFeed } from "@/test/earn-operations";
import { setReducedMotion, stubMatchMedia } from "@/test/media-queries";
import { SANDBOX_PROJECT } from "@/test/projects";
import { dashboardFlagsAt } from "@/test/release-channel-flags";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import * as holdingsSummary from "./earn/holdings/use-holdings-summary";
import { MarketsOverview } from "./markets-overview";
import { EnglishTestI18n } from "./test-i18n";

const USDC = requiredWellKnownMint("USDC", "mainnet-beta");
const PROJECT = `/dashboard/${SANDBOX_PROJECT.id}`;

type SummaryFixture = ReturnType<typeof holdingsSummary.useHoldingsSummary>;
type FeedFixture = ReturnType<typeof earnOperations.useEarnOperations>;

vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/contexts/dashboard-workspace-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/dashboard-workspace-context")>()),
  useDashboardWorkspace: () => ({ flags: mocks.flags }),
  useCanWrite: () => mocks.canWrite,
}));
const STRATEGY_DEFAULTS = {
  ...UNKNOWN_EARN_STRATEGY_PARTICIPATION,
  provider: "kamino",
  depositMints: [USDC],
  sourceKind: "defi",
  apyType: "variable",
  liquidityTerm: "instant",
  status: "active",
  depositSlippage: null,
  withdrawalSlippage: null,
  hostCluster: "mainnet-beta",
  fundable: true,
  feeSponsored: false,
  capabilities: { deposit: true, withdraw: true, depositEligibilityOnboarding: null },
  createdAt: "2026-10-01T00:00:00Z",
  updatedAt: "2026-12-07T10:00:00Z",
} satisfies Omit<EarnCoreStrategy, "id" | "name" | "providerReference" | "rate">;

const SHELF: EarnCoreStrategy[] = [
  {
    ...STRATEGY_DEFAULTS,
    id: "strategy_steakhouse",
    name: "Steakhouse USDC",
    providerReference: "vault_steakhouse",
    rate: {
      value: "0.062",
      measure: "apy",
      basis: "provider_reported",
      observedAt: null,
      source: { provider: STRATEGY_DEFAULTS.provider, providerReference: "vault_steakhouse" },
    },
  },
  {
    ...STRATEGY_DEFAULTS,
    id: "strategy_gauntlet",
    name: "Gauntlet USDC",
    providerReference: "vault_gauntlet",
    rate: {
      value: "0.05",
      measure: "apy",
      basis: "provider_reported",
      observedAt: null,
      source: { provider: STRATEGY_DEFAULTS.provider, providerReference: "vault_gauntlet" },
    },
  },
];

function position(
  id: string,
  providerReference: string,
  overrides: Partial<EarnCustodyPosition> = {}
): EarnCustodyPosition {
  return {
    id,
    provider: "kamino",
    providerReference,
    custodyWalletId: "cwlt_live",
    tokenMint: USDC,
    shareMint: `Share${id}`,
    label: `Kamino ${id}`,
    createdAt: "2026-10-01T00:00:00Z",
    closedAt: null,
    tokenValue: "100",
    shares: "100",
    feeSponsored: false,
    costBasis: null,
    costBasisKnown: true,
    earned: null,
    ...overrides,
  };
}

const POSITIONS = [
  position("steakhouse", "vault_steakhouse", { tokenValue: "500" }),
  position("gauntlet", "vault_gauntlet", { tokenValue: "250" }),
];

/** A settled deposit of `value` USDC into Steakhouse from the live wallet. */
function deposit(id: string, createdAt: string, overrides: Partial<Operation> = {}, value = "400") {
  return testEarnOperation({
    id,
    createdAt,
    updatedAt: "2026-12-07T10:00:00Z",
    intent: {
      kind: "earn.deposit",
      strategyId: "strategy_steakhouse",
      source: { walletId: "cwlt_live" },
      amount: { mint: USDC, value },
    },
    ...overrides,
  });
}

/** A settled withdrawal of 250 USDC from the Steakhouse position. */
function withdrawal(id: string, createdAt: string, overrides: Partial<Operation> = {}) {
  return testEarnOperation({
    id,
    kind: "earn.withdraw",
    createdAt,
    updatedAt: "2026-12-07T10:00:00Z",
    intent: {
      kind: "earn.withdraw",
      positionId: "steakhouse",
      amount: { kind: "token", mint: USDC, value: "250" },
    },
    ...overrides,
  });
}

/** Seven operations: a preparation nobody sent, five movements on show and one past them. */
const FEED = [
  deposit("prepared", "2026-12-07T11:00:00Z", { status: "prepared" }),
  deposit("deposited", "2026-12-07T10:00:00Z"),
  deposit("failed", "2026-12-07T09:00:00Z", {
    status: "failed",
    intent: {
      kind: "earn.deposit",
      strategyId: "strategy_gauntlet",
      source: { walletId: "cwlt_live" },
      amount: { mint: USDC, value: "150" },
    },
  }),
  withdrawal("withdrawn", "2026-12-07T08:00:00Z", {
    result: {
      positionId: "steakhouse",
      signature: null,
      source: { walletId: "cwlt_live" },
      settledAmount: { mint: USDC, value: "249.999999" },
      settlementOutcome: "delivered",
    },
  }),
  withdrawal("withdrawing", "2026-12-07T07:00:00Z", {
    status: "settling",
    intent: { kind: "earn.withdraw", positionId: "gauntlet", amount: { kind: "all" } },
  }),
  deposit("depositing", "2026-12-07T06:00:00Z", { status: "submitted" }, "50"),
  deposit("older", "2026-12-01T00:00:00Z", {}, "10"),
];

function summary(
  overrides: {
    allocation?: Partial<SummaryFixture["allocation"]>;
    balances?: Partial<SummaryFixture["balances"]>;
    shelf?: Partial<SummaryFixture["shelf"]>;
    readStage?: SummaryFixture["readStage"];
    earnedUsd?: string;
    earnedPending?: boolean;
  } = {}
): SummaryFixture {
  const shelf = {
    strategies: SHELF,
    error: undefined,
    isLoading: false,
    refresh: vi.fn(async () => {}),
    ...overrides.shelf,
  };
  return {
    allocation: {
      availableCash: "500",
      depositableCash: "500",
      deployedValue: "750",
      deployedAbsence: undefined,
      offShelfPositionIds: new Set(),
      unrecordedShareMints: new Set(),
      ...overrides.allocation,
    },
    balances: {
      balancesRefreshing: false,
      positions: POSITIONS,
      positionsError: undefined,
      positionsLoading: false,
      positionsReadAt: undefined,
      positionSummary: undefined,
      lastCertifiedPositionSummary: undefined,
      wallets: [
        {
          id: "cwlt_live",
          walletId: "cwlt_live",
          publicKey: "live-wallet",
          label: null,
          purpose: null,
          status: "active",
          isRuntimeExecutionAllowed: true,
        },
      ],
      walletsError: undefined,
      walletsLoading: false,
      balanceOf: () => ({ value: undefined, syncing: false }),
      beginSubmission: () => () => {},
      refresh: vi.fn(async () => {}),
      refreshOperation: async () => {},
      retryFailedReads: async () => {},
      ...overrides.balances,
    },
    movingStrategyKeys: new Set(),
    settlingStrategyKeys: new Set(),
    portfolioApy: { kind: "unknown" },
    readStage: overrides.readStage ?? "ready",
    earnedUsd: Object.hasOwn(overrides, "earnedUsd") ? overrides.earnedUsd : "12.34",
    earnedPending: overrides.earnedPending ?? false,
    retryFailedReads: vi.fn(async () => {}),
    refreshSettledHoldings: vi.fn(),
    shelf,
    listingUnread: shelf.strategies === undefined && !shelf.error,
  };
}

function feed(overrides: Partial<FeedFixture> = {}): FeedFixture {
  return testEarnOperationsFeed({
    operations: FEED,
    retry: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
    ...overrides,
  });
}

const mocks = {
  flags: dashboardFlagsAt("experimental"),
  canWrite: true,
  summary: summary(),
  feed: feed(),
};

/** Nothing anywhere: no positions, no stablecoin, an empty feed. */
function zeroSummary() {
  return summary({
    allocation: { availableCash: "0", deployedValue: "0" },
    balances: { positions: [] },
  });
}

function renderOverview() {
  return render(
    <EnglishTestI18n>
      <MarketsOverview />
    </EnglishTestI18n>
  );
}

function overviewState(container: HTMLElement): string | null {
  return (
    container.querySelector("[data-markets-overview]")?.getAttribute("data-markets-overview") ??
    null
  );
}

function expectTiles(expected: readonly (string | { label: string; href: string })[]) {
  const tiles = within(screen.getByRole("region", { name: "Put money to work" }));
  const links = tiles.getAllByRole("link");
  expect(links).toHaveLength(expected.length);
  for (const [index, tile] of expected.entries()) {
    const label = typeof tile === "string" ? tile : tile.label;
    const link = tiles.getByRole("link", {
      name: (name) => name.startsWith(label),
    });
    expect(links[index]).toBe(link);
    if (typeof tile !== "string") expect(link.getAttribute("href")).toBe(tile.href);
  }
}

function heroSection(): HTMLElement {
  const section = screen.getByRole("heading", { name: "In strategies" }).closest("section");
  if (!section) throw new Error("Expected the In strategies hero");
  return section;
}

beforeEach(() => {
  vi.clearAllMocks();
  // The hero's figure stands at once, so each test reads it whole (`usd-count-up` tests the count).
  stubMatchMedia();
  setReducedMotion(true);
  mocks.flags = dashboardFlagsAt("experimental");
  mocks.canWrite = true;
  mocks.summary = summary();
  mocks.feed = feed();
  vi.spyOn(holdingsSummary, "useHoldingsSummary").mockImplementation(() => mocks.summary);
  vi.spyOn(earnOperations, "useEarnOperations").mockImplementation(() => mocks.feed);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setReducedMotion(false);
});

describe("MarketsOverview", () => {
  it("shows Strategies' own In strategies figure, its strategies and the facts line", () => {
    const { container } = renderOverview();
    expect(overviewState(container)).toBe("ready");
    const hero = heroSection();
    expect(hero.textContent).toContain("$750.00");
    const rows = within(hero).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      "Steakhouse USDCKamino · 6.2% APY$500.00 USDC",
      "Gauntlet USDCKamino · 5.0% APY$250.00 USDC",
    ]);
    expect(within(rows[0]).getByText("USDC").classList.contains("sr-only")).toBe(true);
    expect(hero.textContent).toContain("$500.00available");
    expect(hero.textContent).toContain("+$12.34est. earnings");
  });

  it("keeps a held token with no dollar price in its own units, as Strategies does", () => {
    const tokenMint = requiredWellKnownMint("USDY", "mainnet-beta");
    mocks.summary = summary({
      balances: { positions: [position("yield", "vault_yield", { tokenMint, tokenValue: "12" })] },
    });
    renderOverview();
    const row = within(within(heroSection()).getByRole("listitem"));
    expect(row.getByText("12.00 USDY")).toBeDefined();
    expect(row.getByText("No USD price")).toBeDefined();
  });

  it("keeps every figure beside shares deposited outside SDP, and says it leaves them out", () => {
    mocks.summary = summary({
      allocation: { unrecordedShareMints: new Set(["share-steakhouse"]) },
    });
    renderOverview();
    const hero = within(heroSection());
    expect(hero.getByLabelText("Excludes shares deposited outside SDP.")).toBeDefined();
    expect(hero.getAllByRole("listitem").map((row) => row.textContent)).toEqual([
      "Steakhouse USDCKamino · 6.2% APY$500.00 USDC",
      "Gauntlet USDCKamino · 5.0% APY$250.00 USDC",
    ]);
  });

  it("withholds the figure, rather than replacing the page, when a revalidation fails", () => {
    mocks.summary = summary({
      allocation: { deployedValue: undefined, deployedAbsence: "unreadable" },
      earnedUsd: undefined,
      balances: { positionsError: new Error("positions unavailable") },
    });
    const { container } = renderOverview();
    expect(overviewState(container)).toBe("ready");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(heroSection().textContent).toContain("—");
    expect(heroSection().textContent).not.toContain("$750.00");
    expect(heroSection().textContent).not.toContain("$12.34");
    expect(heroSection().textContent).toContain("—est. earnings");
  });

  it.each([
    ["-0.000001", "≈$0.00", "−$0.000001"],
    ["0.001", "≈$0.00", "+$0.001"],
    ["-2.25", "−$2.25", "−$2.25"],
  ])("shows %s under est. earnings with its exact signed hint", (earnedUsd, display, exact) => {
    mocks.summary = summary({ earnedUsd });
    renderOverview();
    const hero = within(heroSection());
    expect(hero.getByText(display)).toBeDefined();
    expect(hero.getByText("est. earnings")).toBeDefined();
    expect(hero.getByRole("button", { name: (text) => text.includes(exact) })).toBeDefined();
  });

  it("reveals both activity sections together after the live page answers", () => {
    mocks.feed = feed({ historyExpanded: true });
    const latest = vi.spyOn(earnOperations, "useLatestEarnMovementHistory");
    latest.mockReturnValue({ operations: undefined, isLoading: true });
    const { rerender } = renderOverview();
    expect(screen.queryByRole("heading", { name: "Recent activity" })).toBeNull();
    expect(screen.queryByRole("heading", { name: /^Needs action/ })).toBeNull();
    latest.mockReturnValue({ operations: FEED, isLoading: false });
    rerender(
      <EnglishTestI18n>
        <MarketsOverview />
      </EnglishTestI18n>
    );
    expect(screen.getByRole("heading", { name: "Recent activity" })).toBeDefined();
    expect(screen.getByRole("heading", { name: /^Needs action/ })).toBeDefined();
  });

  it("holds the figure, available and earned while a settlement reads, as Strategies does", () => {
    mocks.summary = summary({
      allocation: { availableCash: "321" },
      balances: { balancesRefreshing: true },
    });
    renderOverview();
    const hero = heroSection();
    expect(
      within(hero)
        .getAllByRole("status")
        .map((status) => status.textContent)
    ).toEqual(["Updating balance…", "Updating balance…", "Updating balance…"]);
    // The cash the settlement is re-reading never shows at its old value.
    expect(within(hero).queryByText("$321.00")).toBeNull();
    expect(within(hero).queryByRole("button", { name: /12\.34/ })).toBeNull();
  });

  it("holds only earned while the API withholds it after a settlement", () => {
    mocks.summary = summary({
      allocation: { availableCash: "321" },
      earnedUsd: undefined,
      earnedPending: true,
    });
    renderOverview();
    const hero = heroSection();
    expect(
      within(hero)
        .getAllByRole("status")
        .map((status) => status.textContent)
    ).toEqual(["Updating balance…"]);
    // The figure and the cash never wait on earned.
    expect(within(hero).getByText("$321.00")).toBeDefined();
  });

  it("offers each path to members who can write, two to a row", () => {
    renderOverview();
    expectTiles([
      { label: "Deposit into a strategy", href: `${PROJECT}/markets/earn` },
      { label: "New trade", href: `${PROJECT}/markets/dvp/create` },
      { label: "Offer yield", href: `${PROJECT}/markets/earn?tab=integration` },
      { label: "Withdraw", href: `${PROJECT}/markets/earn` },
    ]);
  });

  it("offers a read-only member only the guide, and lists nothing waiting on them", () => {
    mocks.canWrite = false;
    renderOverview();
    expectTiles(["Offer yield"]);
    expect(screen.queryByRole("heading", { name: /^Needs action/ })).toBeNull();
    expect(screen.getByRole("heading", { name: "Recent activity" })).not.toBeNull();
  });

  it("lists the five newest movements, each opening its Activity row", () => {
    renderOverview();
    const block = screen.getByRole("heading", { name: "Recent activity" }).closest("section");
    if (!block) throw new Error("Expected Recent activity");
    const rows = within(block).getAllByRole("row").slice(1);
    expect(rows.map((row) => within(row).getByRole("link").getAttribute("href"))).toEqual(
      ["deposited", "failed", "withdrawn", "withdrawing", "depositing"].map(
        (id) => `${PROJECT}/markets/earn?tab=movements&transaction=${id}`
      )
    );
    const cells = (row: HTMLElement) =>
      within(row)
        .getAllByRole("cell")
        .slice(1)
        .map((cell) => cell.textContent);
    // Status, the strategy (the status again under it on a phone), and the amount as Activity
    // states it: signed only for a proven wallet transfer, its token spoken after the dollars.
    // The completed deposit has no settlement data, so its dash says why aloud.
    expect(rows.map(cells)).toEqual([
      ["Deposited", "Steakhouse USDCDeposited", "— Amount unavailable."],
      ["Deposit failed", "Gauntlet USDCDeposit failed", "$150.00 USDC"],
      ["Withdrawn", "Kamino steakhouseWithdrawn", "+$249.99 USDC"],
      [
        "Withdrawal pending",
        "Kamino gauntletWithdrawal pending",
        "Set when paidAll holdings requested",
      ],
      ["Depositing", "Steakhouse USDCDepositing", "$50.00 USDC"],
    ]);
    // Each link speaks for its whole row, the token and the line under the amount included.
    expect(
      rows.map((row) => within(row).getByRole("link").querySelector(".sr-only")?.textContent)
    ).toEqual([
      ", Deposited, Steakhouse USDC, — Amount unavailable.",
      ", Deposit failed, Gauntlet USDC, $150.00 USDC",
      ", Withdrawn, Kamino steakhouse, +$249.99 USDC",
      ", Withdrawal pending, Kamino gauntlet, Set when paid, All holdings requested",
      ", Depositing, Steakhouse USDC, $50.00 USDC",
    ]);
    expect(within(block).getByRole("link", { name: "All activity" }).getAttribute("href")).toBe(
      `${PROJECT}/markets/earn?tab=movements`
    );
  });

  it("lists what waits on a member who can write, a failed deposit opening its strategy", () => {
    renderOverview();
    const block = screen.getByRole("heading", { name: /^Needs action/ }).closest("section");
    if (!block) throw new Error("Expected Needs action");
    expect(
      within(block)
        .getAllByRole("link")
        .map((link) => link.getAttribute("href"))
    ).toEqual([`${PROJECT}/markets/earn/strategy_gauntlet`]);
  });

  it("shows a recent movement that settled after the history snapshot expanded", () => {
    mocks.feed = feed({ historyExpanded: true });
    const newlySettled = deposit("newly-settled", "2026-12-07T12:00:00Z");
    vi.spyOn(earnOperations, "useLatestEarnMovementHistory").mockReturnValue({
      operations: [newlySettled],
      isLoading: false,
    });
    renderOverview();
    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("row")[1]?.querySelector("a")?.getAttribute("href")).toBe(
      `${PROJECT}/markets/earn?tab=movements&transaction=newly-settled`
    );
  });

  it("holds what sits under the hero until the feed answers", () => {
    mocks.feed = feed({ operations: undefined });
    const { container } = renderOverview();
    expect(overviewState(container)).toBe("ready");
    expect(screen.queryByRole("heading", { name: "Recent activity" })).toBeNull();
    expect(screen.queryByRole("heading", { name: /^Needs action/ })).toBeNull();
  });

  it("says a failed feed failed rather than claiming no movements", () => {
    mocks.feed = feed({ operations: undefined, error: new Error("feed unavailable") });
    renderOverview();
    const block = screen.getByRole("heading", { name: "Recent activity" }).closest("section");
    expect(block?.textContent).toContain("Recent activity could not be read.");
    expect(within(block ?? document.body).queryByRole("table")).toBeNull();
  });

  it("leaves Recent activity out when nothing has moved", () => {
    mocks.feed = feed({
      operations: [deposit("prepared", "2026-12-07T11:00:00Z", { status: "prepared" })],
    });
    renderOverview();
    expect(screen.queryByRole("heading", { name: "Recent activity" })).toBeNull();
  });

  it("holds the ready footprint while the first reads load", () => {
    mocks.summary = summary({ readStage: "loading", balances: { positions: undefined } });
    const { container } = renderOverview();
    expect(overviewState(container)).toBe("loading");
    expect(container.querySelectorAll('[data-markets-loading="hero"]')).toHaveLength(1);
    expect(container.querySelector('[data-markets-loading="tiles"]')?.children).toHaveLength(4);
    expect(screen.getByRole("heading", { name: "Recent activity" })).toBeDefined();
  });

  it("waits on the shelf as Strategies does", () => {
    mocks.summary = summary({
      readStage: "loading",
      shelf: { strategies: undefined, isLoading: true },
    });
    const { container } = renderOverview();
    expect(overviewState(container)).toBe("loading");
  });

  it("shows one panel with Try again when the first positions read failed", async () => {
    mocks.summary = summary({
      allocation: { deployedValue: undefined, deployedAbsence: "unreadable" },
      readStage: "failed",
      balances: { positions: undefined, positionsError: new Error("positions unavailable") },
    });
    const { container } = renderOverview();
    expect(overviewState(container)).toBe("failed");
    const panel = screen.getByRole("alert");
    expect(panel.textContent).toContain("Couldn't load Markets");
    expect(screen.queryByRole("heading", { name: "In strategies" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Recent activity" })).toBeDefined();
    expect(screen.getByRole("heading", { name: /^Needs action/ })).toBeDefined();
    await userEvent.click(within(panel).getByRole("button", { name: "Try again" }));
    expect(mocks.summary.retryFailedReads).toHaveBeenCalledTimes(1);
    expect(mocks.feed.retry).not.toHaveBeenCalled();
    expect(mocks.feed.refresh).not.toHaveBeenCalled();
  });

  it("fails the same way when the first wallets read failed", () => {
    mocks.summary = summary({
      readStage: "failed",
      balances: { wallets: undefined, walletsError: new Error("wallets unavailable") },
    });
    const { container } = renderOverview();
    expect(overviewState(container)).toBe("failed");
  });

  it("shows the empty balance and offers a custody manager a wallet to fund", () => {
    mocks.summary = zeroSummary();
    mocks.feed = feed({ operations: [] });
    const { container } = renderOverview();
    expect(overviewState(container)).toBe("zero");
    expect(screen.getByRole("heading", { name: "No USD stablecoin balance" })).not.toBeNull();
    expect(screen.getByRole("link", { name: "Fund a wallet" }).getAttribute("href")).toBe(
      `${PROJECT}/wallets`
    );
    expectTiles(["New trade", "Offer yield"]);
    expect(container.textContent).toContain("deposit into a strategy or start a trade.");
  });

  it("offers no wallet to fund where custody does not run", () => {
    mocks.flags = { ...dashboardFlagsAt("experimental"), custody: false };
    mocks.summary = zeroSummary();
    mocks.feed = feed({ operations: [] });
    renderOverview();
    expect(screen.getByRole("heading", { name: "No USD stablecoin balance" })).not.toBeNull();
    expect(screen.queryByRole("link", { name: "Fund a wallet" })).toBeNull();
  });

  it.each([
    ["ready", () => {}],
    [
      "zero",
      () => {
        mocks.summary = zeroSummary();
        mocks.feed = feed({ operations: [] });
      },
    ],
    [
      "failed",
      () => {
        mocks.summary = summary({
          readStage: "failed",
          balances: { positions: undefined, positionsError: new Error("positions unavailable") },
        });
      },
    ],
  ])("omits trading actions and notices without DvP (%s)", (state, arrange) => {
    mocks.flags = { ...dashboardFlagsAt("stable"), earn: true, markets: true };
    arrange();
    const { container } = renderOverview();
    expect(overviewState(container)).toBe(state);
    expect(screen.queryByText(/Trading is unavailable/)).toBeNull();
    expect(screen.queryByText("New trade")).toBeNull();
    expect(container.querySelector('a[href*="/markets/dvp"]')).toBeNull();
  });

  it("offers DvP's own tiles where only DvP runs", () => {
    mocks.flags = { ...dashboardFlagsAt("stable"), dvp: true, markets: true };
    const { container } = renderOverview();
    expect(overviewState(container)).toBe("dvp");
    expectTiles([
      { label: "Delivery vs Payment", href: `${PROJECT}/markets/dvp` },
      { label: "New trade", href: `${PROJECT}/markets/dvp/create` },
    ]);
    expect(screen.queryByRole("heading", { name: "In strategies" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Recent activity" })).toBeNull();
  });
});

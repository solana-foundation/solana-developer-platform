// @vitest-environment jsdom
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { UNKNOWN_EARN_STRATEGY_PARTICIPATION } from "@sdp/types/earn-participation";
import type { Operation } from "@sdp/types/operations";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as earnOperations from "@/lib/earn-operations";
import { testEarnOperation, testEarnOperationsFeed } from "@/test/earn-operations";
import { setReducedMotion, stubMatchMedia } from "@/test/media-queries";
import { SANDBOX_PROJECT } from "@/test/projects";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import type { EarnCustodyPosition } from "./earn/earn-data";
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
  capabilities: { deposit: true, withdraw: true },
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
    earned: "0",
    ...overrides,
  };
}

const POSITIONS = [
  position("steakhouse", "vault_steakhouse", { tokenValue: "500", earned: "10" }),
  position("gauntlet", "vault_gauntlet", { tokenValue: "250", earned: "2.34" }),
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
  withdrawal("withdrawn", "2026-12-07T08:00:00Z"),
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
  } = {}
): SummaryFixture {
  return {
    allocation: {
      availableCash: "500",
      deployedValue: "750",
      deployedAbsence: undefined,
      unrecordedShareMints: new Set(),
      ...overrides.allocation,
    },
    balances: {
      balancesRefreshing: false,
      positions: POSITIONS,
      positionsError: undefined,
      positionsLoading: false,
      positionsReadAt: undefined,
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
      ...overrides.balances,
    },
    portfolioApy: undefined,
    summaryLoading: false,
    refreshSettledHoldings: vi.fn(),
    shelf: {
      strategies: SHELF,
      error: undefined,
      isLoading: false,
      refresh: vi.fn(async () => {}),
      ...overrides.shelf,
    },
  };
}

function feed(overrides: Partial<FeedFixture> = {}): FeedFixture {
  return testEarnOperationsFeed({
    operations: FEED,
    refresh: vi.fn(async () => undefined),
    ...overrides,
  });
}

const mocks = {
  flags: { earn: true, dvp: true, custody: true },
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

function tiles(): { label: string; href: string | null }[] {
  const region = screen.queryByRole("region", { name: "Put money to work" });
  if (!region) return [];
  return within(region)
    .getAllByRole("link")
    .map((link) => ({
      label: link.querySelector(".font-medium")?.textContent ?? "",
      href: link.getAttribute("href"),
    }));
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
  mocks.flags = { earn: true, dvp: true, custody: true };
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
    expect(holdingsSummary.useHoldingsSummary).toHaveBeenCalled();
    const hero = heroSection();
    expect(hero.textContent).toContain("$750.00");
    const rows = within(hero).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      "Steakhouse USDCKamino · 6.2% APY$500.00",
      "Gauntlet USDCKamino · 5.0% APY$250.00",
    ]);
    expect(hero.textContent).toContain("$500.00available");
    expect(hero.textContent).toContain("$12.34earned");
  });

  it("names three strategies, and past three sums the rest in the last row's place", () => {
    mocks.summary = summary({
      allocation: { deployedValue: "1500" },
      balances: {
        positions: ["a", "b", "c", "d", "e"].map((id, index) =>
          position(id, `vault_${id}`, { tokenValue: String(500 - index * 100) })
        ),
      },
    });
    renderOverview();
    const rows = within(heroSection()).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      "Kamino aKamino$500.00",
      "Kamino bKamino$400.00",
      "3 more strategies$600.00",
    ]);
  });

  it("withholds the figure, rather than replacing the page, when a revalidation fails", () => {
    mocks.summary = summary({
      allocation: { deployedValue: undefined, deployedAbsence: "unreadable" },
      balances: { positionsError: new Error("positions unavailable") },
    });
    const { container } = renderOverview();
    expect(overviewState(container)).toBe("ready");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(heroSection().textContent).toContain("—");
    expect(heroSection().textContent).not.toContain("$750.00");
    expect(heroSection().textContent).not.toContain("$12.34");
    expect(heroSection().textContent).toContain("—earned");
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
  });

  it("offers each path to members who can write, two to a row", () => {
    renderOverview();
    expect(tiles()).toEqual([
      { label: "Deposit into a strategy", href: `${PROJECT}/markets/earn` },
      { label: "New trade", href: `${PROJECT}/markets/dvp/create` },
      { label: "Offer yield", href: `${PROJECT}/markets/earn?tab=integration` },
      { label: "Withdraw", href: `${PROJECT}/markets/earn` },
    ]);
  });

  it("offers a read-only member only the guide, and lists nothing waiting on them", () => {
    mocks.canWrite = false;
    renderOverview();
    expect(tiles().map(({ label }) => label)).toEqual(["Offer yield"]);
    expect(screen.queryByRole("heading", { name: /^Needs action/ })).toBeNull();
    expect(screen.getByRole("heading", { name: "Recent movements" })).not.toBeNull();
  });

  it("lists the five newest movements, each opening its Movements row", () => {
    renderOverview();
    const block = screen.getByRole("heading", { name: "Recent movements" }).closest("section");
    if (!block) throw new Error("Expected Recent movements");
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
    // Status, the strategy (the status again under it on a phone), and the amount: signed only
    // when money moved or is moving.
    expect(rows.map(cells)).toEqual([
      ["Deposited", "Steakhouse USDCDeposited", "−$400.00"],
      ["Deposit failed", "Gauntlet USDCDeposit failed", "$150.00"],
      ["Withdrawn", "Kamino steakhouseWithdrawn", "+$250.00"],
      ["Withdrawing", "Kamino gauntletWithdrawing", "All holdings"],
      ["Depositing", "Steakhouse USDCDepositing", "−$50.00"],
    ]);
    expect(within(block).getByRole("link", { name: "All movements" }).getAttribute("href")).toBe(
      `${PROJECT}/markets/earn?tab=movements`
    );
  });

  it("lists what waits on a member who can write", () => {
    renderOverview();
    const block = screen.getByRole("heading", { name: /^Needs action/ }).closest("section");
    if (!block) throw new Error("Expected Needs action");
    expect(
      within(block)
        .getAllByRole("link")
        .map((link) => link.getAttribute("href"))
    ).toEqual([`${PROJECT}/markets/earn?tab=movements&transaction=failed`]);
  });

  it("shows a recent movement that settled after the history snapshot expanded", () => {
    mocks.feed = feed({ historyExpanded: true });
    const newlySettled = deposit("newly-settled", "2026-12-07T12:00:00Z");
    const readLatest = vi
      .spyOn(earnOperations, "useLatestEarnMovementHistory")
      .mockReturnValue({ operations: [newlySettled], isLoading: false });
    renderOverview();
    expect(readLatest).toHaveBeenCalledWith(true);
    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("row")[1]?.querySelector("a")?.getAttribute("href")).toBe(
      `${PROJECT}/markets/earn?tab=movements&transaction=newly-settled`
    );
  });

  it("holds what sits under the hero until the feed answers", () => {
    mocks.feed = feed({ operations: undefined });
    const { container } = renderOverview();
    expect(overviewState(container)).toBe("ready");
    expect(screen.queryByRole("heading", { name: "Recent movements" })).toBeNull();
    expect(screen.queryByRole("heading", { name: /^Needs action/ })).toBeNull();
  });

  it("says a failed feed failed rather than claiming no movements", () => {
    mocks.feed = feed({ operations: undefined, error: new Error("feed unavailable") });
    renderOverview();
    const block = screen.getByRole("heading", { name: "Recent movements" }).closest("section");
    expect(block?.textContent).toContain("Recent movements could not be read.");
    expect(within(block ?? document.body).queryByRole("table")).toBeNull();
  });

  it("leaves Recent movements out when nothing has moved", () => {
    mocks.feed = feed({
      operations: [deposit("prepared", "2026-12-07T11:00:00Z", { status: "prepared" })],
    });
    renderOverview();
    expect(screen.queryByRole("heading", { name: "Recent movements" })).toBeNull();
  });

  it("holds the ready footprint while the first reads load", () => {
    mocks.summary = summary({ balances: { positions: undefined } });
    const { container } = renderOverview();
    expect(overviewState(container)).toBe("loading");
    expect(container.querySelectorAll('[data-markets-loading="hero"]')).toHaveLength(1);
    expect(container.querySelector('[data-markets-loading="tiles"]')?.children).toHaveLength(4);
    expect(screen.queryByRole("heading", { name: "Recent movements" })).toBeNull();
  });

  it("waits on the shelf as Strategies does", () => {
    mocks.summary = summary({ shelf: { strategies: undefined, isLoading: true } });
    const { container } = renderOverview();
    expect(overviewState(container)).toBe("loading");
  });

  it("shows one panel with Try again when the first positions read failed", async () => {
    mocks.summary = summary({
      allocation: { deployedValue: undefined, deployedAbsence: "unreadable" },
      balances: { positions: undefined, positionsError: new Error("positions unavailable") },
    });
    const { container } = renderOverview();
    expect(overviewState(container)).toBe("failed");
    const panel = screen.getByRole("alert");
    expect(panel.textContent).toContain("Couldn't load Markets");
    expect(screen.queryByRole("heading", { name: "In strategies" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Recent movements" })).toBeNull();
    await userEvent.click(within(panel).getByRole("button", { name: "Try again" }));
    expect(mocks.summary.balances.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.summary.shelf.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.feed.refresh).toHaveBeenCalledTimes(1);
  });

  it("fails the same way when the first wallets read failed", () => {
    mocks.summary = summary({
      balances: { wallets: undefined, walletsError: new Error("wallets unavailable") },
    });
    const { container } = renderOverview();
    expect(overviewState(container)).toBe("failed");
  });

  it("says nothing is at work yet, and offers a custody manager a wallet to fund", () => {
    mocks.summary = zeroSummary();
    mocks.feed = feed({ operations: [] });
    const { container } = renderOverview();
    expect(overviewState(container)).toBe("zero");
    expect(screen.getByRole("heading", { name: "Nothing at work yet" })).not.toBeNull();
    expect(screen.getByRole("link", { name: "Fund a wallet" }).getAttribute("href")).toBe(
      `${PROJECT}/wallets`
    );
    expect(tiles().map(({ label }) => label)).toEqual(["New trade", "Offer yield"]);
    expect(container.textContent).toContain("deposit into a strategy or start a trade.");
  });

  it("offers no wallet to fund where custody does not run", () => {
    mocks.flags = { earn: true, dvp: true, custody: false };
    mocks.summary = zeroSummary();
    mocks.feed = feed({ operations: [] });
    renderOverview();
    expect(screen.getByRole("heading", { name: "Nothing at work yet" })).not.toBeNull();
    expect(screen.queryByRole("link", { name: "Fund a wallet" })).toBeNull();
  });

  it("claims zero only once the feed shows nothing on the move", () => {
    mocks.summary = zeroSummary();
    mocks.feed = feed({ operations: undefined });
    const loading = renderOverview();
    expect(overviewState(loading.container)).toBe("loading");
    cleanup();

    // A deposit on its way to its position is in neither figure, so the page reads ready.
    mocks.feed = feed({
      operations: [deposit("moving", "2026-12-07T06:00:00Z", { status: "submitted" })],
    });
    const moving = renderOverview();
    expect(overviewState(moving.container)).toBe("ready");
    expect(heroSection().textContent).toContain("$0.00");
  });

  it("reads a funded project with nothing deposited as ready at $0.00", () => {
    mocks.summary = summary({
      allocation: { deployedValue: "0", availableCash: "500" },
      balances: { positions: [] },
    });
    mocks.feed = feed({ operations: [] });
    const { container } = renderOverview();
    expect(overviewState(container)).toBe("ready");
    expect(heroSection().textContent).toContain("$0.00");
    expect(within(heroSection()).queryAllByRole("listitem")).toHaveLength(0);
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
          balances: { positions: undefined, positionsError: new Error("positions unavailable") },
        });
      },
    ],
  ])("names no trade anywhere without DvP (%s)", (state, arrange) => {
    mocks.flags = { earn: true, dvp: false, custody: true };
    arrange();
    const { container } = renderOverview();
    expect(overviewState(container)).toBe(state);
    expect(container.textContent).not.toMatch(/trade/i);
    expect(container.querySelector('a[href*="/markets/dvp"]')).toBeNull();
  });

  it("offers DvP's own tiles where only DvP runs, and reads nothing from Earn", () => {
    mocks.flags = { earn: false, dvp: true, custody: true };
    const { container } = renderOverview();
    expect(overviewState(container)).toBe("dvp");
    expect(tiles()).toEqual([
      { label: "Delivery vs Payment", href: `${PROJECT}/markets/dvp` },
      { label: "New trade", href: `${PROJECT}/markets/dvp/create` },
    ]);
    expect(holdingsSummary.useHoldingsSummary).not.toHaveBeenCalled();
    expect(earnOperations.useEarnOperations).not.toHaveBeenCalled();
  });
});

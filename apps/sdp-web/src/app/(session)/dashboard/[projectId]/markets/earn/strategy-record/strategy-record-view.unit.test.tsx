// @vitest-environment jsdom
import type { EarnCorePositionSummary, EarnCoreStrategy } from "@sdp/types/earn-core";
import type { Operation } from "@sdp/types/operations";
import { earnStrategyParticipation } from "@sdp/types/provider-access";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { earnStrategyReferenceKey } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-strategy";
import {
  announceEarnSubmission,
  markEarnSubmissionMoving,
  resetEarnSubmissionsForTest,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-submissions";
import * as catalogueShelves from "@/app/(session)/dashboard/[projectId]/markets/earn/holdings/use-holdings-catalogue-shelves";
import * as holdingsSummary from "@/app/(session)/dashboard/[projectId]/markets/earn/holdings/use-holdings-summary";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import {
  DashboardPageTitleContext,
  type DashboardPageTitleOverride,
} from "@/components/dashboard-page-title-context";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import * as earnOperations from "@/lib/earn-operations";
import { resetIdempotencyKeyStoresForTests } from "@/lib/idempotency-key-store";
import {
  stubFundingWallets,
  testFundingWallet,
  testTokenBalance,
} from "@/test/earn-funding-wallets";
import {
  testCancellation,
  testEarnOperation,
  testEarnOperationsFeed,
  testPendingWithdrawal,
} from "@/test/earn-operations";
import { stubResizeObserver } from "@/test/resize-observer";
import { FreshSWRCache } from "@/test/swr";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import { EarnStrategyRecord } from "./strategy-record-view";

type SummaryFixture = ReturnType<typeof holdingsSummary.useHoldingsSummary>;
type ShelvesFixture = ReturnType<typeof catalogueShelves.useHoldingsCatalogueShelves>;
type FeedFixture = ReturnType<typeof earnOperations.useEarnOperations>;
type Position = NonNullable<SummaryFixture["balances"]["positions"]>[number];

vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/contexts/dashboard-workspace-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/dashboard-workspace-context")>()),
  useDashboardWorkspace: () => ({ sdpEnvironment: mocks.environment }),
  useCanWrite: () => mocks.canWrite,
}));

const USDC = requiredWellKnownMint("USDC", "devnet");
const SHARE_MINT = "Share1111111111111111111111111111111111111";
const SIGNATURE = "5igNaTuRe1111111111111111111111111111111111111111111111111111111";
const PROVIDER_ACCESS = { kamino: { entitled: true, configured: true, enabled: true } };

function strategy(overrides: Partial<EarnCoreStrategy> = {}): EarnCoreStrategy {
  return {
    ...earnStrategyParticipation("kamino"),
    id: "strategy-steakhouse",
    provider: "kamino",
    providerReference: "vault-steakhouse",
    name: "Steakhouse USDC",
    sourceKind: "defi",
    depositMints: [USDC],
    shareMint: SHARE_MINT,
    apyType: "variable",
    rate: {
      value: "0.062",
      measure: "apy",
      basis: "provider_reported",
      observedAt: "2026-12-01T00:00:00Z",
      source: { provider: "kamino", providerReference: "vault-steakhouse" },
    },
    liquidityTerm: "instant",
    riskMetadata: { tvlUsd: 31_000_000, curator: "steakhouse" },
    status: "active",
    depositSlippage: null,
    withdrawalSlippage: null,
    hostCluster: "devnet",
    fundable: true,
    feeSponsored: false,
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-01T00:00:00Z",
    capabilities: { deposit: true, withdraw: true, depositEligibilityOnboarding: null },
    ...overrides,
  };
}

const issuerGated = strategy({
  capabilities: {
    deposit: true,
    withdraw: true,
    depositEligibilityOnboarding: { label: "Issuer Connect", url: "https://issuer.example" },
  },
});

/** A strategy whose provider publishes nothing beyond its catalogue row. */
function bareStrategy(): EarnCoreStrategy {
  const { riskMetadata: _risk, shareMint: _share, rate, ...rest } = strategy();
  return { ...rest, rate: { ...rate, value: null, observedAt: null } };
}

function position(overrides: Partial<Position> = {}): Position {
  return {
    id: "position-1",
    provider: "kamino",
    providerReference: "vault-steakhouse",
    label: "Steakhouse USDC",
    custodyWalletId: "wallet-1",
    tokenMint: USDC,
    shareMint: SHARE_MINT,
    shares: "1000",
    tokenValue: "1203.92",
    createdAt: "2026-09-02T10:00:00Z",
    closedAt: null,
    feeSponsored: false,
    costBasis: "1200",
    costBasisKnown: true,
    earned: "3.92",
    ...overrides,
  };
}

function positionSummary(
  total: Partial<EarnCorePositionSummary["totalsByToken"][number]> = {}
): EarnCorePositionSummary {
  const totals = [
    {
      tokenMint: USDC,
      walletCount: 1,
      positionCount: 1,
      unavailablePositionCount: 0,
      tokenValue: "1203.92",
      costBasis: "1200",
      earned: "3.92",
      ...total,
    },
  ];
  return {
    walletCount: 1,
    positionCount: 1,
    unavailablePositionCount: 0,
    costBasisCoverage: "complete",
    unknownCostBasisPositionCount: 0,
    totalsByStrategy: [
      {
        provider: "kamino",
        providerReference: "vault-steakhouse",
        label: "Steakhouse USDC",
        walletCount: 1,
        positionCount: 1,
        totalsByToken: totals,
      },
    ],
    totalsByToken: totals,
  };
}

function summary(
  overrides: {
    allocation?: Partial<SummaryFixture["allocation"]>;
    balances?: Partial<SummaryFixture["balances"]>;
  } = {}
): SummaryFixture {
  const shelf = {
    strategies: [strategy()],
    error: undefined,
    isLoading: false,
    refresh: vi.fn(async () => {}),
  };
  return {
    allocation: {
      availableCash: "500",
      depositableCash: "500",
      deployedValue: "1203.92",
      deployedAbsence: undefined,
      offShelfPositionIds: new Set(),
      unrecordedShareMints: new Set(),
      ...overrides.allocation,
    },
    balances: {
      balancesRefreshing: false,
      positions: [position()],
      positionsError: undefined,
      positionsLoading: false,
      positionsReadAt: undefined,
      positionSummary: positionSummary(),
      lastCertifiedPositionSummary: undefined,
      wallets: [
        {
          id: "wallet-1",
          walletId: "wallet-1",
          publicKey: "Wa11et1111111111111111111111111111111111111",
          label: "Treasury",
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
    readStage: "ready",
    earnedUsd: "3.92",
    earnedPending: false,
    retryFailedReads: vi.fn(async () => {}),
    refreshSettledHoldings: vi.fn(),
    shelf,
    listingUnread: false,
  };
}

/** The summary while the feed has never answered, which fails the positions read. */
function feedFailedSummary(): SummaryFixture {
  return summary({
    allocation: {
      deployedValue: undefined,
      deployedAbsence: "unreadable",
      unrecordedShareMints: undefined,
    },
    balances: { positionsError: new Error("Operation history unavailable") },
  });
}

function shelves(overrides: Partial<ShelvesFixture> = {}): ShelvesFixture {
  const catalogueStrategies =
    "catalogueStrategies" in overrides ? overrides.catalogueStrategies : [strategy()];
  return {
    catalogueCluster: "mainnet-beta",
    catalogueStrategies,
    // Each shelf's last answer: the listed rows, unless a test drops a failed shelf's rows.
    lastReadStrategies: catalogueStrategies,
    catalogueError: undefined,
    catalogueLoading: false,
    mainnetCatalogueError: undefined,
    mainnetCatalogueLoading: false,
    devnetCatalogueError: undefined,
    devnetCatalogueLoading: false,
    refreshCatalogue: vi.fn(async () => undefined),
    ...overrides,
  };
}

/** A delivered deposit into the record's strategy from wallet-1, signed and dated. */
function signedDeposit(id: string, signature: string, createdAt: string): Operation {
  return testEarnOperation({
    id,
    createdAt,
    intent: {
      kind: "earn.deposit",
      strategyId: "strategy-steakhouse",
      source: { walletId: "wallet-1" },
      amount: { mint: USDC, value: "1200" },
    },
    result: {
      strategyId: "strategy-steakhouse",
      positionId: "position-1",
      source: { walletId: "wallet-1" },
      signature,
      settledAmount: { mint: USDC, value: "1200" },
      settlementOutcome: "delivered",
    },
  });
}

/** A queued withdrawal of everything from the position, waiting on the provider to pay it. */
function waitingRequest(changes: Partial<Operation> = {}): Operation {
  return testEarnOperation({
    id: "request-1",
    kind: "earn.withdraw",
    status: "settling",
    intent: { kind: "earn.withdraw", positionId: "position-1", amount: { kind: "all" } },
    resourceRef: { kind: "earn.withdrawal_request", id: "queued-request" },
    nextAction: { type: "wait", reason: "Waiting for the provider" },
    ...changes,
  });
}

/**
 * A solver-queue request out of a position, in the request state the API last recorded: paid from
 * Nov 20, and there to cancel once unpaid after Nov 27 (PRO-2695).
 */
function queuedRequest(
  status: NonNullable<NonNullable<Operation["result"]>["withdrawalRequest"]>["status"],
  changes: {
    id?: string;
    positionId?: string;
    createdAt?: string;
    paymentCanStartAt?: string;
  } = {}
): Operation {
  const positionId = changes.positionId ?? "position-1";
  return waitingRequest({
    id: changes.id ?? "request-1",
    createdAt: changes.createdAt ?? "2026-11-13T12:00:00Z",
    intent: { kind: "earn.withdraw", positionId, amount: { kind: "all" } },
    resourceRef: { kind: "earn.withdrawal_request", id: `queued-${positionId}` },
    canCancel: status === "expired_cancelable",
    cancelRequestedAt: status === "cancelling" ? "2026-11-28T12:00:00Z" : null,
    result: {
      positionId,
      strategyId: "strategy-steakhouse",
      signature: null,
      source: { walletId: "wallet-1" },
      settledAmount: null,
      settlementOutcome: null,
      withdrawalRequest: {
        status,
        paymentCanStartAt: changes.paymentCanStartAt ?? "2026-11-20T12:00:00Z",
        sharesRecoverableAfter: "2026-11-27T12:00:00Z",
      },
    },
  });
}

const mocks: {
  environment: "sandbox" | "production";
  canWrite: boolean;
  summary: SummaryFixture;
  shelves: ShelvesFixture;
  operations: Operation[];
  ended: Operation[];
  /** The feed's read state over its rows: `operations: undefined` while it reads. */
  feed: Partial<FeedFixture>;
} = {
  environment: "sandbox",
  canWrite: true,
  summary: summary(),
  shelves: shelves(),
  operations: [],
  ended: [],
  feed: {},
};

beforeEach(() => {
  mocks.environment = "sandbox";
  mocks.canWrite = true;
  mocks.summary = summary();
  mocks.shelves = shelves();
  mocks.operations = [];
  mocks.ended = [];
  mocks.feed = {};
  vi.spyOn(holdingsSummary, "useHoldingsSummary").mockImplementation(() => mocks.summary);
  vi.spyOn(catalogueShelves, "useHoldingsCatalogueShelves").mockImplementation(() => mocks.shelves);
  vi.spyOn(earnOperations, "useEarnOperations").mockImplementation(() =>
    testEarnOperationsFeed({ operations: mocks.operations, ended: mocks.ended, ...mocks.feed })
  );
  // The sections open in place over reads of their own, answered here: the wallets a deposit
  // pays from and the review's observation of what a section prepared. A
  // preparation never answers, so nothing past it runs.
  stubResizeObserver();
  stubFundingWallets(testFundingWallet("wallet-1", "Treasury", [testTokenBalance(USDC, "500")]));
  vi.spyOn(earnOperations, "useEarnOperation").mockImplementation((_operationId, initial) => ({
    operation: initial,
    error: undefined,
    refresh: async () => undefined,
    update: async () => undefined,
  }));
  vi.spyOn(earnDashboardClient, "cancel").mockImplementation(() => new Promise(() => {}));
  vi.spyOn(earnDashboardClient, "withdraw").mockImplementation(() => new Promise(() => {}));
  vi.spyOn(earnDashboardClient, "refresh").mockImplementation(() => new Promise(() => {}));
  sessionStorage.clear();
  resetIdempotencyKeyStoresForTests();
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetEarnSubmissionsForTest();
});

beforeAll(async () => {
  // Transform the sections once, so the first one a test opens waits on no build and
  // findByRole's timeout covers only the open.
  await Promise.all([
    import("@/app/(session)/dashboard/[projectId]/markets/earn/earn-cancel-section"),
    import("@/app/(session)/dashboard/[projectId]/markets/earn/earn-deposit-section"),
    import("@/app/(session)/dashboard/[projectId]/markets/earn/earn-withdraw-section"),
  ]);
});

/** The shell's header, reduced to what the record sets in it: its title and actions. */
function Header({ children }: { children: ReactNode }) {
  const [title, setTitle] = useState<DashboardPageTitleOverride | null>(null);
  return (
    <DashboardPageTitleContext.Provider value={setTitle}>
      <header>
        <h1>{title?.title}</h1>
        <div data-testid="header-actions">{title?.actions}</div>
      </header>
      {children}
    </DashboardPageTitleContext.Provider>
  );
}

/** A fresh record element, so a rerender reads the mocks again. */
function recordElement(strategyId = "strategy-steakhouse") {
  return (
    <EnglishTestI18n>
      <Header>
        <EarnStrategyRecord
          canImportFireblocks={false}
          providerAccess={PROVIDER_ACCESS}
          strategyId={strategyId}
        />
      </Header>
    </EnglishTestI18n>
  );
}

function renderRecord(strategyId = "strategy-steakhouse") {
  return render(recordElement(strategyId));
}

function headerActions() {
  return within(screen.getByTestId("header-actions"));
}

/** The positions read still waiting, as on a first load. */
const POSITIONS_READING = {
  balances: { positions: undefined, positionsLoading: true, positionSummary: undefined },
} as const;

/** The feed still waiting on its first answer: no rows and no error. */
const FEED_READING = { operations: undefined, ended: undefined } as const;

/**
 * The record's one skeleton, the route's own: the panel busy with nothing of the record under
 * the title, and the header holding its actions' place.
 */
function expectRecordSkeleton() {
  const panel = document.querySelector('[data-strategy-record="found"]');
  expect(panel?.getAttribute("aria-busy")).toBe("true");
  expect(document.querySelectorAll("[data-strategy-record-loading]")).toHaveLength(1);
  expect(document.querySelector("[data-strategy-record-body]")).toBeNull();
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Steakhouse USDC");
  expect(headerActions().queryAllByRole("button")).toHaveLength(0);
  expect(screen.getByTestId("header-actions").querySelector(".animate-pulse")).not.toBeNull();
}

/** The record shown: no skeleton left, nothing busy, and its body in place. */
function expectRecordShown() {
  const panel = document.querySelector('[data-strategy-record="found"]');
  expect(panel?.hasAttribute("aria-busy")).toBe(false);
  expect(document.querySelector("[data-strategy-record-loading]")).toBeNull();
  expect(document.querySelector("[data-strategy-record-body]")).not.toBeNull();
}

/** A Details line's value, by its label. */
function detail(label: string): HTMLElement {
  const term = screen.getAllByText(label).find((element) => element.tagName === "DT");
  const value = term?.nextElementSibling;
  if (!(value instanceof HTMLElement)) throw new Error(`Expected a ${label} line`);
  return value;
}

/** The state band: the first line of the block it shares with the section it opens. */
function band(): HTMLElement {
  const body = document.querySelector("[data-strategy-record-body]");
  const element = body?.firstElementChild?.firstElementChild?.firstElementChild;
  if (!(element instanceof HTMLElement)) throw new Error("Expected the record band");
  return element;
}

/** The Position block: its value, the facts under it, and Try again when a read failed. */
function positionBlock(): HTMLElement {
  const block = screen.getByRole("heading", { name: "Position" }).closest("section");
  if (block === null) throw new Error("Expected the Position block");
  return block;
}

/** The one withdrawal request row in a state. */
function request(state: string): HTMLElement {
  const rows = [...document.querySelectorAll<HTMLElement>(`[data-request-state="${state}"]`)];
  const [row] = rows;
  if (rows.length !== 1 || row === undefined) {
    throw new Error(`Expected one ${state} request, found ${rows.length}`);
  }
  return row;
}

describe("EarnStrategyRecord", () => {
  it("names a held strategy, says it is active and offers Withdraw and Deposit", async () => {
    const user = userEvent.setup();
    renderRecord();

    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Steakhouse USDC");
    expect(band().textContent).toBe("Active position");
    expect(screen.getByText("$1,203.92")).toBeTruthy();
    expect(detail("Funded from").textContent).toBe("Treasury");

    // Each verb opens its section in place under the band, its heading taking focus.
    await user.click(headerActions().getByRole("button", { name: "Withdraw" }));
    const exit = await screen.findByRole("region", { name: "Withdraw from Steakhouse USDC" });
    expect(document.activeElement).toBe(within(exit).getByRole("heading"));
    expect(
      headerActions().getByRole("button", { name: "Withdraw" }).getAttribute("aria-pressed")
    ).toBe("true");

    // Another verb takes the section's place.
    await user.click(headerActions().getByRole("button", { name: "Deposit" }));
    const deposit = await screen.findByRole("region", { name: "Deposit into Steakhouse USDC" });
    expect(document.activeElement).toBe(within(deposit).getByRole("heading"));
    expect(screen.queryByRole("region", { name: "Withdraw from Steakhouse USDC" })).toBeNull();
    expect(
      headerActions().getByRole("button", { name: "Withdraw" }).getAttribute("aria-pressed")
    ).toBe("false");
    expect(
      headerActions().getByRole("button", { name: "Deposit" }).getAttribute("aria-pressed")
    ).toBe("true");

    // Pressed again, its verb closes it.
    await user.click(headerActions().getByRole("button", { name: "Deposit" }));
    expect(
      headerActions().getByRole("button", { name: "Deposit" }).getAttribute("aria-pressed")
    ).toBe("false");
    expect(deposit.closest("[data-earn-section-frame]")?.hasAttribute("inert")).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("holds the header's verbs while the open section's request is in flight", async () => {
    const user = userEvent.setup();
    const preparation = Promise.withResolvers<Operation>();
    vi.spyOn(earnDashboardClient, "withdraw").mockReturnValue(preparation.promise);
    renderRecord();
    const verbsDisabled = () =>
      headerActions()
        .getAllByRole("button")
        .map((verb) => verb.hasAttribute("disabled"));

    await user.click(headerActions().getByRole("button", { name: "Withdraw" }));
    const exit = await screen.findByRole("region", { name: "Withdraw from Steakhouse USDC" });
    await user.type(within(exit).getByLabelText("Amount"), "10");
    await user.click(within(exit).getByRole("button", { name: "Review" }));
    // Neither verb can close or swap the section under its preparation.
    await waitFor(() => expect(verbsDisabled()).toEqual([true, true]));

    await act(async () => preparation.reject(new Error("The vault can't be read")));
    expect(verbsDisabled()).toEqual([false, false]);
  });

  it.each([
    { verb: "Withdraw", other: "Redeem", amount: { kind: "all" } },
    {
      verb: "Redeem",
      other: "Withdraw",
      amount: { kind: "intermediate", mint: USDC, value: "10" },
    },
  ] as const)("spins only $verb while the submission is moving", ({ verb, other, amount }) => {
    mocks.summary = summary({
      balances: {
        positions: [
          position({
            parIntermediate: {
              mint: USDC,
              amount: "10",
              withdrawableAmount: "10",
              tokenValue: "10",
            },
          }),
        ],
      },
    });
    const strategy = "Steakhouse USDC";
    announceEarnSubmission({
      projectId: "prj_test_sandbox",
      operation: testEarnOperation({
        id: "withdrawal-1",
        kind: "earn.withdraw",
        status: "submitted",
        intent: { kind: "earn.withdraw", positionId: "position-1", amount },
      }),
      strategy,
      moving: true,
    });
    // A deposit into another strategy moves nothing here.
    announceEarnSubmission({
      projectId: "prj_test_sandbox",
      operation: testEarnOperation({ id: "deposit-elsewhere", status: "submitted" }),
      strategy,
      moving: true,
    });
    renderRecord();
    const busy = (name: RegExp) =>
      headerActions().getByRole("button", { name }).getAttribute("aria-busy") === "true";
    expect(busy(new RegExp(`^${verb}`))).toBe(true);
    expect(busy(new RegExp(`^${other}`))).toBe(false);
    expect(busy(/^Deposit/)).toBe(false);

    // Waiting on a person or the provider, or once its watch goes cold, the verb is free again.
    act(() => markEarnSubmissionMoving("withdrawal-1", false));
    expect(busy(new RegExp(`^${verb}`))).toBe(false);
  });

  it("shows the rate alone where nothing is held, open to deposits", () => {
    mocks.summary = summary({ balances: { positions: [], positionSummary: undefined } });
    renderRecord();

    expect(band().textContent).toBe("Open to deposits");
    const questions = document.querySelector("[data-strategy-record-questions]")?.textContent;
    expect(questions).toContain("Deposit USDC directly.");
    expect(questions).not.toMatch(/Jupiter|Pay with/);
    expect(screen.queryByText("Position")).toBeNull();
    expect(screen.getByText("6.2%")).toBeTruthy();
    expect(headerActions().queryByRole("button", { name: "Withdraw" })).toBeNull();
    expect(headerActions().getByRole("button", { name: "Deposit" })).toBeTruthy();
    expect(within(band()).queryByRole("link", { name: /Start onboarding/ })).toBeNull();
  });

  it("keeps the position's figures beside shares deposited outside SDP, and says so", () => {
    mocks.summary = summary({ allocation: { unrecordedShareMints: new Set([SHARE_MINT]) } });
    renderRecord();

    expect(band().textContent).toBe("Active position");
    expect(screen.getByText("$1,203.92")).toBeTruthy();
    expect(screen.queryByText("Could not read")).toBeNull();
    expect(screen.getByText("Excludes shares deposited outside SDP.")).toBeTruthy();
  });

  it("says a wallet holds shares deposited outside SDP where there is no position", () => {
    mocks.summary = summary({
      allocation: { unrecordedShareMints: new Set([SHARE_MINT]) },
      balances: { positions: [], positionSummary: undefined },
    });
    renderRecord();

    expect(band().textContent).toBe("Open to deposits");
    expect(screen.getByText("6.2%")).toBeTruthy();
    expect(screen.getByText("A wallet holds shares deposited outside SDP.")).toBeTruthy();
    expect(headerActions().queryByRole("button", { name: "Withdraw" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("links to the issuer in Deposit when no wallet is available", async () => {
    const user = userEvent.setup();
    const eligibility = vi.spyOn(earnDashboardClient, "depositEligibility");
    stubFundingWallets();
    mocks.shelves = shelves({ catalogueStrategies: [issuerGated] });
    mocks.summary = summary({ balances: { positions: [], positionSummary: undefined } });
    render(recordElement(), { wrapper: FreshSWRCache });

    expect(screen.queryByRole("link", { name: /Start onboarding/ })).toBeNull();
    await user.click(headerActions().getByRole("button", { name: "Deposit" }));
    const deposit = await screen.findByRole("region", { name: "Deposit into Steakhouse USDC" });
    const link = within(deposit).getByRole("link", {
      name: "Start onboarding with Issuer Connect",
    });
    expect(link.getAttribute("href")).toBe("https://issuer.example");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(deposit.textContent).toContain(
      "Deposits require an approved account and funding wallet with Issuer Connect."
    );
    expect(eligibility).not.toHaveBeenCalled();
  });

  it("offers no onboarding prompt for a wallet approved in Deposit", async () => {
    const user = userEvent.setup();
    const eligibility = vi
      .spyOn(earnDashboardClient, "depositEligibility")
      .mockResolvedValue({ eligible: true });
    mocks.shelves = shelves({ catalogueStrategies: [issuerGated] });
    render(recordElement(), { wrapper: FreshSWRCache });

    expect(eligibility).not.toHaveBeenCalled();
    expect(screen.queryByRole("link", { name: /Start onboarding/ })).toBeNull();
    await user.click(headerActions().getByRole("button", { name: "Deposit" }));
    const deposit = await screen.findByRole("region", { name: "Deposit into Steakhouse USDC" });
    await user.type(within(deposit).getByLabelText("Amount"), "10");
    expect(eligibility).toHaveBeenCalledExactlyOnceWith({
      strategyId: issuerGated.id,
      walletId: "wallet-1",
    });
    expect(within(deposit).getByRole("button", { name: "Review" }).hasAttribute("disabled")).toBe(
      false
    );
    expect(screen.queryByRole("link", { name: /Start onboarding/ })).toBeNull();
  });

  it("states what a provider does not publish in words, never 0 or a dash", () => {
    const bare = bareStrategy();
    mocks.shelves = shelves({ catalogueStrategies: [bare] });
    mocks.summary = summary({ balances: { positions: [], positionSummary: undefined } });
    renderRecord();

    for (const label of ["Curator", "Total deposits", "Deployed", "Share token", "Fees", "Audit"]) {
      expect(detail(label).textContent).toBe("Not published");
    }
    expect(screen.getAllByText("Not published").length).toBeGreaterThan(6);
    const body = document.querySelector("[data-strategy-record-body]")?.textContent ?? "";
    expect(body).not.toContain("—");
    expect(body).not.toMatch(/\b0(\.0+)?%/);
  });

  it("gives a member who cannot write no actions, but lets them read a request", () => {
    mocks.canWrite = false;
    // The request escrowed every share, so the position reads empty while it is open.
    mocks.summary = summary({ balances: { positions: [position({ shares: "0" })] } });
    mocks.operations = [waitingRequest()];
    renderRecord();

    expect(headerActions().queryAllByRole("button")).toHaveLength(0);
    const waiting = request("waiting");
    // No date is on record yet, so its line names the wallet alone.
    expect(waiting.textContent).toBe("All holdingsWithdrawal pendingTreasury");
    expect(within(waiting).queryByRole("button")).toBeNull();
  });

  it("says how much a pending withdrawal asked for, or who sets the amount", () => {
    mocks.summary = summary({ balances: { positions: [position({ shares: "0" })] } });
    mocks.operations = [testPendingWithdrawal()];
    renderRecord();
    expect(band().textContent).toBe("Withdrawal pending$100.00 requested.");
    cleanup();

    mocks.operations = [testPendingWithdrawal({}, "provider_order")];
    renderRecord();
    expect(band().textContent).toBe("Withdrawal pendingKamino sets the amount when it pays.");
  });

  it("says from when the provider pays a request, with nothing to press", () => {
    mocks.summary = summary({ balances: { positions: [position({ shares: "0" })] } });
    mocks.operations = [queuedRequest("fulfillable")];
    renderRecord();

    const waiting = request("waiting");
    expect(waiting.textContent).toContain("Withdrawal pending");
    expect(waiting.textContent).toContain("Treasury · Payable after Nov 20, 2026");
    expect(within(waiting).queryByRole("button")).toBeNull();
    expect(headerActions().queryByRole("button", { name: "Cancel withdrawal" })).toBeNull();
  });

  it("states the provider's dates as the review does, in UTC, whatever zone the viewer is in", () => {
    // Still Jan 1 in New York.
    vi.stubEnv("TZ", "America/New_York");
    mocks.summary = summary({ balances: { positions: [position({ shares: "0" })] } });
    mocks.operations = [queuedRequest("pending", { paymentCanStartAt: "2027-01-02T02:30:00Z" })];
    renderRecord();
    expect(request("waiting").textContent).toMatch(
      /Treasury · Payable after Jan 2, 2027, 2:30\sAM UTC$/
    );
    cleanup();

    mocks.operations = [queuedRequest("expired_cancelable")];
    renderRecord();
    expect(request("ready").textContent).toMatch(/Treasury · Expired Nov 27, 2026, 12:00\sPM UTC/);
  });

  it("says a withdrawal expired where its figures are missing, never that it is settling", () => {
    // The API withholds both until the withdrawal is cancelled.
    mocks.summary = {
      ...summary({
        balances: {
          positions: [position({ pendingExit: { tokenValue: "100" } })],
          positionSummary: positionSummary({ costBasis: null, earned: null }),
        },
      }),
      settlingStrategyKeys: new Set([earnStrategyReferenceKey("kamino", "vault-steakhouse")]),
    };
    mocks.operations = [queuedRequest("expired_cancelable")];
    renderRecord();

    expect(detail("Est. earnings").textContent).toBe("Withdrawal expired");
    expect(detail("Deposited").textContent).toBe("Withdrawal expired");
    expect(screen.queryByText("Waiting for settlement")).toBeNull();
  });

  it("cancels an unpaid withdrawal in place from the header", async () => {
    const user = userEvent.setup();
    mocks.summary = summary({ balances: { positions: [position({ shares: "0" })] } });
    mocks.operations = [queuedRequest("expired_cancelable")];
    renderRecord();

    const ready = request("ready");
    expect(band().textContent).toContain("Withdrawal expired");
    expect(ready.textContent).toContain("Withdrawal expired");
    expect(ready.textContent).toContain("Treasury · Expired Nov 27, 2026");
    // The header's Cancel is the only one for a lone request.
    expect(within(ready).queryByRole("button")).toBeNull();
    const cancel = headerActions().getByRole("button", { name: "Cancel withdrawal" });
    await user.click(cancel);
    const section = await screen.findByRole("region", { name: "Cancel withdrawal" });
    expect(document.activeElement).toBe(within(section).getByRole("heading"));
    expect(cancel.getAttribute("aria-pressed")).toBe("true");
    expect(earnDashboardClient.cancel).toHaveBeenCalledExactlyOnceWith(
      "request-1",
      expect.any(String)
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the other verbs beside Cancel while part of the position is still held", () => {
    mocks.summary = summary({
      balances: { positions: [position({ shares: "500", tokenValue: "601.96" })] },
    });
    mocks.operations = [
      {
        ...queuedRequest("expired_cancelable"),
        intent: {
          kind: "earn.withdraw",
          positionId: "position-1",
          amount: { kind: "token", mint: USDC, value: "500" },
        },
      },
    ];
    renderRecord();

    expect(request("ready").textContent).toContain("$500.00 USDC");
    const verbs = ["Cancel withdrawal", "Withdraw more", "Deposit"];
    expect(headerActions().getAllByRole("button")).toEqual(
      verbs.map((name) => headerActions().getByRole("button", { name }))
    );
  });

  it("gives each request its own Cancel where several can be cancelled", async () => {
    const user = userEvent.setup();
    vi.spyOn(earnDashboardClient, "cancel").mockRejectedValue(new Error("Veda can't be read"));
    mocks.summary = summary({
      balances: {
        positions: [position({ shares: "0" }), position({ id: "position-2", shares: "0" })],
      },
    });
    mocks.operations = [
      queuedRequest("expired_cancelable"),
      queuedRequest("expired_cancelable", {
        id: "request-2",
        positionId: "position-2",
        createdAt: "2026-11-01T12:00:00Z",
      }),
    ];
    renderRecord();

    expect(headerActions().queryByRole("button", { name: "Cancel withdrawal" })).toBeNull();
    const cancels = screen.getAllByRole("button", { name: "Cancel withdrawal" });
    expect(cancels.map((button) => button.dataset.earnCancel)).toEqual(["request-1", "request-2"]);
    const [, second] = cancels;
    if (second === undefined) throw new Error("Expected a second Cancel");
    await user.click(second);
    const section = await screen.findByRole("region", { name: "Cancel withdrawal" });
    expect(earnDashboardClient.cancel).toHaveBeenCalledExactlyOnceWith(
      "request-2",
      expect.any(String)
    );
    await within(section).findByText("Veda can't be read");
    await user.click(within(section).getByRole("button", { name: "Keep withdrawal" }));
    expect(screen.queryByRole("region", { name: "Cancel withdrawal" })).toBeNull();
    expect(document.activeElement).toBe(second);
  });

  it.each([
    { link: "request-1", opens: true },
    // One already paid, cancelled or not there to cancel yet.
    { link: "request-elsewhere", opens: false },
  ])("answers a link to cancel $link once, leaving the URL", async ({ link, opens }) => {
    window.history.replaceState(null, "", `/?cancel=${link}`);
    mocks.summary = summary({ balances: { positions: [position({ shares: "0" })] } });
    mocks.operations = [queuedRequest("expired_cancelable")];
    renderRecord();

    if (opens) await screen.findByRole("region", { name: "Cancel withdrawal" });
    expect(earnDashboardClient.cancel).toHaveBeenCalledTimes(opens ? 1 : 0);
    expect(screen.queryByRole("region") !== null).toBe(opens);
    expect(window.location.search).toBe("");
  });

  it("spins Cancel while SDP moves the cancellation, the request reading Cancelling", () => {
    const withdrawal = {
      ...queuedRequest("expired_cancelable"),
      canCancel: false,
      cancelRequestedAt: "2026-11-28T12:00:00Z",
    };
    mocks.summary = summary({ balances: { positions: [position({ shares: "0" })] } });
    mocks.operations = [withdrawal];
    announceEarnSubmission({
      projectId: "prj_test_sandbox",
      operation: testCancellation(withdrawal),
      strategy: "Steakhouse USDC",
      moving: true,
    });
    renderRecord();

    const cancel = () => headerActions().queryByRole("button", { name: /^Cancel withdrawal/ });
    expect(cancel()?.getAttribute("aria-busy")).toBe("true");
    expect(request("returning").textContent).toContain("Cancelling");
    act(() => markEarnSubmissionMoving("cancel-request-1", false));
    expect(cancel()).toBeNull();
  });

  it("still cancels a request whose position has closed: the provider holds its shares", () => {
    mocks.summary = summary({
      balances: { positions: [position({ shares: "0", closedAt: "2026-11-30T00:00:00Z" })] },
    });
    mocks.operations = [queuedRequest("expired_cancelable")];
    renderRecord();

    expect(request("ready").textContent).toContain("Cancel to get your shares back.");
    expect(headerActions().getByRole("button", { name: "Cancel withdrawal" })).toBeTruthy();
  });

  it("tells a member who cannot write that a request went unpaid, with nothing to press", () => {
    mocks.canWrite = false;
    mocks.summary = summary({ balances: { positions: [position({ shares: "0" })] } });
    mocks.operations = [queuedRequest("expired_cancelable")];
    renderRecord();

    const ready = request("ready");
    expect(ready.textContent).toContain("Treasury · Expired Nov 27, 2026");
    expect(ready.textContent).not.toContain("Cancel to get");
    expect(within(ready).queryByRole("button")).toBeNull();
    expect(headerActions().queryAllByRole("button")).toHaveLength(0);
  });

  it("says a request is being cancelled while its provider closes it", () => {
    mocks.summary = summary({ balances: { positions: [position({ shares: "0" })] } });
    mocks.operations = [queuedRequest("cancelling")];
    renderRecord();

    const returning = request("returning");
    expect(returning.textContent).toContain("Cancelling");
    expect(returning.textContent).toContain("Treasury · Requested Nov 13, 2026");
    expect(within(returning).queryByRole("button")).toBeNull();
  });

  it("promises no payment for a request that closed with no outcome SDP could identify", () => {
    mocks.summary = summary({ balances: { positions: [position({ shares: "0" })] } });
    mocks.operations = [queuedRequest("closed_or_unknown")];
    renderRecord();

    const checking = request("checking");
    expect(checking.textContent).toContain("Checking outcome");
    expect(checking.textContent).toContain("Treasury · Requested Nov 13, 2026");
    expect(within(checking).queryByRole("button")).toBeNull();
  });

  it("lists a cancelled request, without opening anything", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    mocks.operations = [
      waitingRequest({
        status: "cancelled",
        result: {
          positionId: "position-1",
          strategyId: "strategy-steakhouse",
          signature: null,
          source: { walletId: "wallet-1" },
          settledAmount: null,
          settlementOutcome: "cancelled",
        },
      }),
    ];
    renderRecord();

    const returned = request("returned");
    expect(returned.textContent).toContain("Cancelled");
    expect(returned.textContent).toContain("Treasury · Requested Nov 11, 2026");
    expect(within(returned).queryByRole("button")).toBeNull();
  });

  it("lists a request its provider did not pay above one still waiting", () => {
    mocks.summary = summary({
      balances: {
        positions: [
          position({ shares: "0" }),
          position({ id: "position-2", custodyWalletId: "wallet-1", shares: "0" }),
        ],
      },
    });
    mocks.operations = [
      queuedRequest("pending"),
      queuedRequest("expired_cancelable", {
        id: "request-2",
        positionId: "position-2",
        createdAt: "2026-11-01T12:00:00Z",
      }),
    ];
    renderRecord();

    const states = [...document.querySelectorAll("[data-request-state]")].map((row) =>
      row.getAttribute("data-request-state")
    );
    expect(states).toEqual(["ready", "waiting"]);
  });

  it("states a closed deposit status once and omits funding instructions with nothing held", () => {
    mocks.shelves = shelves({
      catalogueStrategies: [
        strategy({
          capabilities: { deposit: false, withdraw: true, depositEligibilityOnboarding: null },
        }),
      ],
    });
    mocks.summary = summary({ balances: { positions: [], positionSummary: undefined } });
    renderRecord();

    expect(headerActions().queryByRole("button", { name: "Deposit" })).toBeNull();
    // Keep the phone's action row at its loading height without showing a second status.
    expect(
      screen
        .getByTestId("header-actions")
        .querySelector('.invisible[aria-hidden="true"] .animate-pulse')
    ).not.toBeNull();
    expect(band().textContent).toBe("Not taking deposits");
    expect(screen.getAllByText("Not taking deposits")).toHaveLength(1);
    expect(screen.queryByText("Which stablecoins can I use?")).toBeNull();
  });

  it("keeps the closed reason alongside Withdraw when the band shows a position", () => {
    mocks.shelves = shelves({
      catalogueStrategies: [
        strategy({
          capabilities: { deposit: false, withdraw: true, depositEligibilityOnboarding: null },
        }),
      ],
    });
    renderRecord();
    expect(band().textContent).toBe("Active position");
    expect(headerActions().getByText("Not taking deposits")).toBeTruthy();
    expect(headerActions().getByRole("button", { name: "Withdraw" })).toBeTruthy();
  });

  it("shows a mixed stablecoin position and each of its wallets in dollars", () => {
    const second = {
      tokenMint: requiredWellKnownMint("USDG", "devnet"),
      tokenValue: "10.5",
      costBasis: "10",
      earned: "0.5",
    };
    const ledger = positionSummary();
    ledger.totalsByStrategy[0].totalsByToken.push({ ...ledger.totalsByToken[0], ...second });
    mocks.summary = summary({
      balances: {
        positionSummary: ledger,
        positions: [
          position(),
          position({ id: "position-2", custodyWalletId: "wallet-2", ...second }),
        ],
      },
    });
    renderRecord();

    expect(screen.getByText("$1,214.42")).toBeTruthy();
    expect(detail("Deposited").textContent).toBe("$1,210.00");
    expect(detail("Est. earnings").textContent).toBe("+$4.42");
    expect(screen.getByText("$1,203.92")).toBeTruthy();
    expect(screen.getByText("$10.50")).toBeTruthy();
    expect(screen.getByText(/^\+\$0\.50 est\. earnings since /)).toBeTruthy();
  });

  it("writes net principal below zero with a minus, never a dash", () => {
    mocks.summary = summary({
      balances: { positionSummary: positionSummary({ costBasis: "-50", earned: "1253.92" }) },
    });
    renderRecord();

    expect(screen.getByText("−$50.00")).toBeTruthy();
  });

  it("explains the earnings wait without inferring a loss from the displayed balance", () => {
    const holding = { tokenValue: "1.999999", costBasis: "2", earned: null };
    const balances = {
      positions: [position(holding)],
      lastCertifiedPositionSummary: positionSummary(),
    };
    mocks.summary = summary({ balances: { ...balances, positionSummary: undefined } });
    const view = renderRecord();

    expect(screen.getByText("$1.99")).toBeTruthy();
    expect(detail("Deposited").textContent).toBe("$2.00");
    expect(detail("Est. earnings").textContent).toBe("Updating");
    expect(screen.queryByText("Net change")).toBeNull();
    expect(screen.queryByRole("status", { name: "Updating balance…" })).toBeNull();

    mocks.summary = summary({
      balances: { ...balances, positionSummary: positionSummary(holding) },
    });
    view.rerender(recordElement());
    expect(detail("Est. earnings").textContent).toBe("Updating");
    expect(screen.getByRole("button", { name: /30 seconds/ })).toBeTruthy();

    const settled = { ...holding, tokenValue: "2.000001", earned: "0.000001" };
    mocks.summary = summary({
      balances: { positions: [position(settled)], positionSummary: positionSummary(settled) },
    });
    view.rerender(recordElement());
    expect(detail("Est. earnings").textContent).toBe("≈$0.00");
    expect(screen.queryByText("Updating")).toBeNull();
    expect(screen.queryByRole("button", { name: /30 seconds/ })).toBeNull();
  });

  it("reads a sub-cent change as about zero, with its sign and digits in the hint", () => {
    const holding = { tokenValue: "1.999999", costBasis: "2", earned: "-0.000001" };
    mocks.summary = summary({
      balances: { positions: [position(holding)], positionSummary: positionSummary(holding) },
    });
    renderRecord();
    expect(detail("Est. earnings").textContent).toBe("≈$0.00");
    expect(
      screen.getByRole("button", {
        name: /Estimated earnings are −\$0\.000001\. .*since its last full exit\./,
      })
    ).toBeTruthy();
  });

  it("keeps both signs and the available dates in the wallet breakdown", () => {
    mocks.summary = summary({
      balances: {
        positions: [
          position({ tokenValue: "1199.5", earned: "-0.5" }),
          position({
            id: "position-2",
            custodyWalletId: "wallet-2",
            costBasis: "0",
            tokenValue: "3.920001",
            earned: "3.920001",
            createdAt: "",
          }),
        ],
      },
    });
    renderRecord();

    expect(screen.getByText(/^−\$0\.50 est\. earnings since /)).toBeDefined();
    expect(screen.getByText("+$3.92 est. earnings.")).toBeDefined();
    expect(detail("Est. earnings").textContent).toBe("+$3.92");
  });

  it("words each refreshing wallet without a status region of its own", () => {
    mocks.summary = summary({
      balances: {
        balancesRefreshing: true,
        positions: [position(), position({ id: "position-2", custodyWalletId: "wallet-2" })],
      },
    });
    renderRecord();
    const wallets = screen.getByRole("heading", { name: "By wallet" }).closest("section");
    if (!wallets) throw new Error("Expected the wallets");
    expect(within(wallets).getAllByText("Updating balance…")).toHaveLength(2);
    expect(within(wallets).queryByRole("status")).toBeNull();
  });

  it("holds the band while the feed reads again, then says a provider's settlement in words", () => {
    // The API withholds earned and deposited while a movement is unsettled.
    const withheld = summary({
      balances: { positionSummary: positionSummary({ costBasis: null, earned: null }) },
    });
    mocks.summary = withheld;
    const view = renderRecord();
    expect(band().textContent).toBe("Active position");

    // Only the feed tells which movement is under way, so while it reads the band holds its
    // place and the two withheld figures refresh, claiming no failed read.
    mocks.feed = FEED_READING;
    view.rerender(recordElement());
    expect(band().getAttribute("aria-hidden")).toBe("true");
    expect(screen.getAllByRole("status", { name: "Updating balance…" })).toHaveLength(2);
    expect(screen.queryByText("Could not read")).toBeNull();

    mocks.summary = {
      ...withheld,
      settlingStrategyKeys: new Set([earnStrategyReferenceKey("kamino", "vault-steakhouse")]),
    };
    mocks.feed = {};
    view.rerender(recordElement());
    expect(band().textContent).toBe("Active position");
    expect(screen.getAllByText("Waiting for settlement")).toHaveLength(2);
  });

  it("reads its state and every position figure unread until the feed has answered once", async () => {
    const user = userEvent.setup();
    const error = new Error("Operation history unavailable");
    mocks.summary = feedFailedSummary();
    mocks.feed = { ...FEED_READING, error };
    const view = renderRecord();

    // A withdrawal waiting on its provider is only in the feed: Active would hide it, and its
    // value would be left out unsaid.
    expect(band().textContent).toBe("Could not read");
    expect(within(positionBlock()).getAllByText("Could not read")).toHaveLength(4);
    expect(screen.queryByText("$1,203.92")).toBeNull();
    expect(headerActions().getByRole("button", { name: "Withdraw" })).toBeTruthy();

    await user.click(within(positionBlock()).getByRole("button", { name: "Try again" }));
    expect(mocks.summary.retryFailedReads).toHaveBeenCalledOnce();

    // A later read that fails keeps the feed's last word.
    mocks.feed = { error };
    view.rerender(recordElement());
    expect(band().textContent).toBe("Active position");
    mocks.operations = [waitingRequest()];
    view.rerender(recordElement());
    expect(band().textContent).toContain("Withdrawal pending");
  });

  it("opens Deployed's allocation on a click or a key press, never on hover", async () => {
    const user = userEvent.setup();
    mocks.shelves = shelves({
      catalogueStrategies: [
        strategy({
          composition: {
            asOf: "2026-12-01T00:00:00Z",
            fetchedAt: "2026-12-01T00:00:00Z",
            allocations: [
              { reserve: "reserve-1", marketName: "Main Market", actualPct: "60" },
              { reserve: "reserve-2", marketName: "JLP Market", actualPct: "35" },
            ],
            unallocated: { pct: "5" },
          },
        }),
      ],
    });
    renderRecord();

    const toggle = within(detail("Deployed")).getByRole("button", {
      name: /Show where it is deployed/,
    });
    expect(toggle.textContent).toContain("95.0%");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.pointerEnter(toggle);
    fireEvent.mouseEnter(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Main Market")).toBeNull();

    await user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const allocation = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
    if (!allocation) throw new Error("Expected the allocation");
    expect(
      within(allocation)
        .getAllByRole("term")
        .map((term) => [term.textContent, term.nextElementSibling?.textContent])
    ).toEqual([
      ["Main Market", "60.0%"],
      ["JLP Market", "35.0%"],
      ["Held in vault", "5.0%"],
    ]);

    await user.keyboard("{Enter}");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await user.keyboard(" ");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("links the last transaction to the explorer on the strategy's cluster", () => {
    mocks.operations = [signedDeposit("deposit-1", SIGNATURE, "2026-12-01T10:00:00.000Z")];
    renderRecord();

    const link = within(detail("Last transaction")).getByRole("link", {
      name: "View the transaction in Solana Explorer",
    });
    const href = new URL(link.getAttribute("href") ?? "");
    expect(href.pathname).toBe(`/tx/${SIGNATURE}`);
    expect(href.searchParams.get("cluster")).toBe("devnet");
  });

  it("keeps a newer transaction the feed holds only as ended", () => {
    const older = "o1derSig1111111111111111111111111111111111111111111111111111111";
    mocks.operations = [signedDeposit("deposit-old", older, "2026-11-01T10:00:00.000Z")];
    mocks.ended = [signedDeposit("deposit-new", SIGNATURE, "2026-12-01T10:00:00.000Z")];
    renderRecord();

    const link = within(detail("Last transaction")).getByRole("link", {
      name: "View the transaction in Solana Explorer",
    });
    expect(new URL(link.getAttribute("href") ?? "").pathname).toBe(`/tx/${SIGNATURE}`);
  });

  it("draws nothing that reads on its own beside the hooks it shares with Strategies", () => {
    // useHoldingsSummary, both shelves and the feed are mocked here, so any request is a read
    // something else on the record makes.
    const network = vi.fn(async () => new Response(null, { status: 599 }));
    vi.stubGlobal("fetch", network);
    mocks.summary = summary({ balances: { positions: [position({ shares: "0" })] } });
    mocks.operations = [
      queuedRequest("expired_cancelable"),
      signedDeposit("deposit-1", SIGNATURE, "2026-11-30T12:00:00Z"),
    ];
    renderRecord();

    expect(request("ready")).toBeTruthy();
    expect(network).not.toHaveBeenCalled();
  });

  it("says when a strategy no shelf lists has no record, with the way back", () => {
    renderRecord("strategy-retired");

    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Strategy");
    expect(screen.getByText("Strategy not found")).toBeTruthy();
    const back = screen.getByRole("link", { name: "Back to Earn" });
    expect(back.getAttribute("href")).toContain("/dashboard/prj_test_sandbox/markets/earn");
    // A writer's header keeps the action row the route held, empty and hidden.
    const space = screen.getByTestId("header-actions").firstElementChild;
    expect(space?.getAttribute("aria-hidden")).toBe("true");
    expect(headerActions().queryAllByRole("button")).toHaveLength(0);
  });

  it("holds no action space in a viewer's header, which offers them no action", () => {
    mocks.canWrite = false;
    renderRecord("strategy-retired");

    expect(screen.getByTestId("header-actions").childElementCount).toBe(0);
  });

  it("links the provider's terms but omits funding instructions for a mainnet preview", () => {
    mocks.shelves = shelves({
      catalogueStrategies: [
        strategy({ hostCluster: "mainnet-beta", liquidityTerm: "delayed", redemptionDelayDays: 7 }),
      ],
    });
    renderRecord();

    const terms = within(detail("Terms")).getByRole("link", { name: "Kamino terms" });
    expect(terms.getAttribute("href")).toBe("https://kamino.com/terms");
    expect(terms.getAttribute("target")).toBe("_blank");
    expect(detail("Liquidity").textContent).toBe("T+7 days");
    const questions = document.querySelector("[data-strategy-record-questions]")?.textContent;
    expect(questions).toContain("Kamino states a redemption delay of 7 days.");
    expect(questions).not.toContain("has not published when it pays");
    expect(questions).not.toContain("Which stablecoins can I use?");
  });

  it("explains conditional swap funding using the same direct mint as the picker", () => {
    mocks.environment = "production";
    mocks.shelves = shelves({
      catalogueStrategies: [
        strategy({
          hostCluster: "mainnet-beta",
          depositMints: [requiredWellKnownMint("USDT", "mainnet-beta")],
        }),
      ],
    });
    renderRecord();

    const questions = document.querySelector("[data-strategy-record-questions]")?.textContent;
    expect(questions).toContain("Deposit USDT directly. If you see “Pay with”");
    expect(questions).toContain("Jupiter swaps it to USDT in the same transaction.");
  });

  it("states Veda's share lock as a lock, never as when a withdrawal pays", () => {
    mocks.shelves = shelves({
      catalogueStrategies: [
        strategy({
          ...earnStrategyParticipation("veda"),
          provider: "veda",
          liquidityTerm: "delayed",
          redemptionDelayDays: 1,
        }),
      ],
    });
    renderRecord();

    // Details states the same lock, never T+1, which would say when a withdrawal pays.
    expect(detail("Liquidity").textContent).toBe("1-day share lock");
    const questions = document.querySelector("[data-strategy-record-questions]")?.textContent;
    expect(questions).toContain("Veda locks shares for 1 day after a deposit.");
    expect(questions).toContain("Withdrawal timing is unavailable for Veda.");
    expect(questions).not.toMatch(/redemption delay/i);
  });

  it("keeps the strategy it found while a later read of its shelf fails", async () => {
    const user = userEvent.setup();
    mocks.shelves = shelves({
      catalogueStrategies: [],
      lastReadStrategies: [strategy()],
      devnetCatalogueError: new Error("down"),
    });
    renderRecord();

    expect(screen.queryByText("Couldn't read this strategy")).toBeNull();
    expect(band().textContent).toBe("Active position");
    await user.click(headerActions().getByRole("button", { name: "Withdraw" }));
    expect(
      await screen.findByRole("region", { name: "Withdraw from Steakhouse USDC" })
    ).toBeTruthy();
  });

  it("re-reads both shelves from Try again when they failed", async () => {
    const user = userEvent.setup();
    mocks.shelves = shelves({
      catalogueStrategies: undefined,
      catalogueError: new Error("down"),
      mainnetCatalogueError: new Error("down"),
      devnetCatalogueError: new Error("down"),
    });
    renderRecord();

    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(mocks.summary.shelf.refresh).toHaveBeenCalledOnce();
    expect(mocks.shelves.refreshCatalogue).toHaveBeenCalledOnce();
  });

  it("keeps the rate when the position read fails, with Try again beside it", async () => {
    const user = userEvent.setup();
    mocks.summary = summary({
      balances: { positions: undefined, positionsError: new Error("down") },
    });
    renderRecord();

    expect(screen.getByText("6.2%")).toBeTruthy();
    expect(screen.getByText("Couldn’t load your position.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(mocks.summary.retryFailedReads).toHaveBeenCalledOnce();
  });

  it("holds its place while the shelves read", () => {
    mocks.shelves = shelves({ catalogueStrategies: undefined, catalogueLoading: true });
    renderRecord();

    expect(
      document.querySelector('[data-strategy-record="loading"]')?.getAttribute("aria-busy")
    ).toBe("true");
    expect(document.querySelectorAll("[data-strategy-record-loading]")).toHaveLength(1);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("holds one skeleton until its holdings and the feed have both answered", () => {
    mocks.summary = summary(POSITIONS_READING);
    mocks.feed = FEED_READING;
    const view = renderRecord();
    expectRecordSkeleton();

    // The positions answer first, but only the feed names the state, so nothing shows yet.
    mocks.summary = summary();
    view.rerender(recordElement());
    expectRecordSkeleton();

    // Then the whole record at once.
    mocks.feed = {};
    view.rerender(recordElement());
    expectRecordShown();
    expect(band().textContent).toBe("Active position");
    expect(screen.getByText("$1,203.92")).toBeTruthy();
    expect(headerActions().getByRole("button", { name: "Withdraw" })).toBeTruthy();
    expect(headerActions().getByRole("button", { name: "Deposit" })).toBeTruthy();
  });

  it("shows the record once the feed fails to read, stating what it can", () => {
    mocks.feed = FEED_READING;
    const view = renderRecord();
    expectRecordSkeleton();

    mocks.summary = feedFailedSummary();
    mocks.feed = { ...FEED_READING, error: new Error("Operation history unavailable") };
    view.rerender(recordElement());
    expectRecordShown();
    expect(band().textContent).toBe("Could not read");
    expect(headerActions().getByRole("button", { name: "Withdraw" })).toBeTruthy();
  });

  it("shows the record once the positions read fails, with Try again", () => {
    mocks.summary = summary(POSITIONS_READING);
    const view = renderRecord();
    expectRecordSkeleton();

    mocks.summary = summary({
      balances: { positions: undefined, positionsError: new Error("down") },
    });
    view.rerender(recordElement());
    expectRecordShown();
    expect(screen.getByText("6.2%")).toBeTruthy();
    expect(screen.getByText("Couldn’t load your position.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("never returns to its skeleton once shown, refreshing each block in place", () => {
    const view = renderRecord();
    expectRecordShown();

    // Both reads wait again, as after a project's caches drop.
    mocks.summary = summary(POSITIONS_READING);
    mocks.feed = FEED_READING;
    view.rerender(recordElement());

    expectRecordShown();
    expect(band().getAttribute("aria-hidden")).toBe("true");
    expect(document.querySelector("[data-strategy-record-position-loading]")).not.toBeNull();
    expect(document.querySelector("[data-strategy-record-questions]")).not.toBeNull();
    expect(headerActions().getByRole("button", { name: "Deposit" })).toBeTruthy();
  });

  // SWR marks a re-read with nothing read as loading and keeps the error until one succeeds.
  it("keeps the failed view while Try again reads the shelves again", async () => {
    const user = userEvent.setup();
    const reading = () => new Promise<never>(() => {});
    const failed = shelves({
      catalogueStrategies: undefined,
      catalogueError: new Error("down"),
      mainnetCatalogueError: new Error("down"),
      devnetCatalogueError: new Error("down"),
      refreshCatalogue: vi.fn(reading),
    });
    const base = summary();
    mocks.summary = { ...base, shelf: { ...base.shelf, refresh: vi.fn(reading) } };
    mocks.shelves = failed;
    const view = renderRecord();
    expect(screen.getByText("Couldn't read this strategy")).toBeTruthy();

    // SWR keeps each error while the re-read runs, with nothing read to show.
    await user.click(screen.getByRole("button", { name: "Try again" }));
    mocks.shelves = { ...failed, catalogueLoading: true };
    view.rerender(recordElement());

    expect(screen.getByText("Couldn't read this strategy")).toBeTruthy();
    const retry = screen.getByRole("button", { name: /^Try again/ });
    expect(retry.getAttribute("aria-busy")).toBe("true");
  });
});

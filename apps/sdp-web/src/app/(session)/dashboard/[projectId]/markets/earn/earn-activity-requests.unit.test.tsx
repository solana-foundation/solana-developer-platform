// @vitest-environment jsdom
import type { EarnStrategy, EarnVaultPosition } from "@sdp/types/earn";
import { UNPUBLISHED_EARN_STRATEGY_FACTS } from "@sdp/types/earn-strategy-facts";
import {
  isTerminalOperationStatus,
  type Operation,
  type OperationSource,
} from "@sdp/types/operations";
import { earnStrategyParticipation } from "@sdp/types/provider-access";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import * as dashboardFetchModule from "@/lib/dashboard-fetch";
import { DASHBOARD_SWR_CONFIG } from "@/lib/dashboard-swr-config";
import { compareOperationsNewestFirst } from "@/lib/earn-operations";
import { stubResizeObserver } from "@/test/resize-observer";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import type { EarnFundingWallet } from "./earn-funding-wallets";
import { EarnMovements } from "./earn-movements";
import { EarnOperationReviewModal } from "./earn-operation-review";
import type { EarnActivityLink } from "./use-earn-activity-link";

// Activity over its real feed, filtered reads and review dialog: only the transport is fake, so
// every request the tab makes is counted here.
let transport: MockInstance<typeof dashboardFetchModule.dashboardRequest>;
const flags = vi.hoisted(() => ({ earn: false, markets: true, custody: true }));
vi.mock("@/contexts/dashboard-workspace-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/dashboard-workspace-context")>()),
  useOptionalDashboardWorkspace: () => ({ flags }),
}));
vi.mock("next/navigation", () => import("@/test/next-navigation"));

stubResizeObserver();

const USDC = requiredWellKnownMint("USDC", "mainnet-beta");
const SHARES = "Share1111111111111111111111111111111111111";
const POLL_MS = 15_000;

/** Minutes past noon on one day, so rows sort by the minute they started. */
const at = (minute: number) => new Date(Date.UTC(2026, 10, 18, 12, minute)).toISOString();

function strategy(id: string, name: string): EarnStrategy {
  return {
    ...earnStrategyParticipation("kamino"),
    ...UNPUBLISHED_EARN_STRATEGY_FACTS,
    id,
    name,
    provider: "kamino",
    providerReference: `vault-${id}`,
    sourceKind: "defi",
    depositMints: [USDC],
    apyType: "variable",
    liquidityTerm: "instant",
    status: "active",
    depositSlippage: null,
    withdrawalSlippage: null,
    hostCluster: "devnet",
    fundable: true,
    feeSponsored: false,
    createdAt: at(0),
    updatedAt: at(0),
  };
}
const treasury = strategy("treasury", "Treasury USDC");
const reserve = strategy("reserve", "Reserve USDC");

function position(id: string, strategyId: string, label: string): EarnVaultPosition {
  return {
    id,
    provider: "kamino",
    providerReference: `vault-${strategyId}`,
    label,
    custodyWalletId: "cwlt_treasury",
    tokenMint: USDC,
    shareMint: SHARES,
    createdAt: at(0),
    closedAt: null,
    feeSponsored: false,
    shares: "10",
    tokenValue: "10",
  };
}

const positions = [
  position("treasury-position", "treasury", "Treasury vault"),
  position("reserve-position", "reserve", "Reserve vault"),
];

function fundingWallet(id: string, label: string, publicKey: string): EarnFundingWallet {
  return {
    id,
    walletId: `provider-${id}`,
    publicKey,
    label,
    purpose: null,
    status: "active",
    isRuntimeExecutionAllowed: true,
    balances: [],
  };
}
const wallets = [
  fundingWallet("cwlt_treasury", "Treasury", "Treasury111111111111111111111111111111111111"),
  fundingWallet("cwlt_ops", "Operations", "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"),
];
/** The customer the API knows by reference; any other wallet it knows by address alone. */
const CUSTOMER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

function deposit(
  id: string,
  status: Operation["status"],
  minute: number,
  overrides: Partial<Operation> = {}
): Operation {
  return {
    id,
    kind: "earn.deposit",
    status,
    environment: "sandbox",
    intent: {
      kind: "earn.deposit",
      strategyId: "treasury",
      source: { walletId: "cwlt_treasury" },
      amount: { mint: USDC, value: "100" },
    },
    actionId: "action",
    version: 1,
    nextAction: isTerminalOperationStatus(status) ? null : { type: "wait", reason: "Waiting" },
    terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
    buildRef: null,
    resourceRef: null,
    result: null,
    canCancel: false,
    cancelRequestedAt: null,
    error: null,
    createdAt: at(minute),
    updatedAt: at(minute),
    ...overrides,
  };
}

/** A withdrawal of everything from a position, which SDP has not recorded yet. */
function withdrawal(
  id: string,
  status: Operation["status"],
  minute: number,
  positionId = "treasury-position"
): Operation {
  return deposit(id, status, minute, {
    kind: "earn.withdraw",
    intent: { kind: "earn.withdraw", positionId, amount: { kind: "all" } },
  });
}

/** What SDP recorded once a treasury movement delivered. */
const delivered: NonNullable<Operation["result"]> = {
  positionId: "treasury-position",
  strategyId: "treasury",
  source: { walletId: "cwlt_treasury" },
  signature: "signature",
  settledAmount: { mint: USDC, value: "99" },
  settlementOutcome: "delivered",
};

/** A completed deposit into the reserve from one wallet. */
function depositFrom(
  source: OperationSource,
  id: string,
  minute: number,
  status: Operation["status"] = "completed"
): Operation {
  return deposit(id, status, minute, {
    intent: {
      kind: "earn.deposit",
      strategyId: "reserve",
      source,
      amount: { mint: USDC, value: "100" },
    },
  });
}

/** What the API holds. Each test starts from the same project. */
const server: { operations: Operation[] } = { operations: [] };

/** The API places a withdrawal by its position's vault before SDP records which strategy. */
function strategyOf(operation: Operation): string | undefined {
  if (operation.intent.kind === "earn.deposit") return operation.intent.strategyId;
  const { positionId } = operation.intent;
  const vault = positions.find(({ id }) => id === positionId)?.providerReference;
  return [treasury, reserve].find(({ providerReference }) => providerReference === vault)?.id;
}

/** Whose each position is, as the API knows it: the ones the page reads, and one it never has. */
const walletByPosition = new Map([
  ...positions.map(({ id, custodyWalletId }) => [id, custodyWalletId] as const),
  ["position-never-read", "cwlt_ops"],
]);

/** The wallet behind an operation, which the API stores before SDP records a movement. */
function sourceOf(operation: Operation): OperationSource {
  if (operation.intent.kind === "earn.deposit") return operation.intent.source;
  const { positionId } = operation.intent;
  const walletId = walletByPosition.get(positionId);
  if (walletId === undefined) throw new Error(`No wallet holds position ${positionId}`);
  return { walletId };
}

function matchesWallet(operation: Operation, query: URLSearchParams): boolean {
  const source = sourceOf(operation);
  const walletId = query.get("walletId");
  const ownerAddress = query.get("ownerAddress");
  return (
    (walletId === null || ("walletId" in source && source.walletId === walletId)) &&
    (ownerAddress === null || ("ownerAddress" in source && source.ownerAddress === ownerAddress))
  );
}

function matchesStatus(operation: Operation, status: string | null): boolean {
  if (status === null) return true;
  if (status === "active") return !isTerminalOperationStatus(operation.status);
  if (status === "movement") return operation.status !== "prepared";
  return operation.status === status;
}

/**
 * `GET /v1/operations` over the server's rows with the filters Activity sends: newest first, a
 * page of `limit` at a time, the cursor counting the rows before it.
 */
function answer(path: string): Response {
  const url = new URL(path, "https://dashboard.test");
  if (url.pathname !== "/api/dashboard/operations") {
    return Response.json({ error: { code: "NOT_FOUND", message: "Not here" } }, { status: 404 });
  }
  const query = url.searchParams;
  const ids = query.get("operationIds")?.split(",");
  const matching = server.operations
    .filter(
      (operation) =>
        (query.get("scope") === "all" ||
          (query.get("scope") === "customers") === "ownerAddress" in sourceOf(operation)) &&
        matchesWallet(operation, query) &&
        (ids === undefined || ids.includes(operation.id)) &&
        matchesStatus(operation, query.get("status")) &&
        (query.get("kind") === null || operation.kind === query.get("kind")) &&
        (query.get("strategyId") === null || strategyOf(operation) === query.get("strategyId"))
    )
    .sort(compareOperationsNewestFirst);
  const start = Number(query.get("cursor") ?? 0);
  const end = start + Number(query.get("limit") ?? matching.length);
  const data = {
    operations: matching.slice(start, end),
    nextCursor: end < matching.length ? String(end) : null,
  };
  const owned = data.operations.flatMap((operation) => {
    const source = sourceOf(operation);
    if (!("ownerAddress" in source)) return [];
    const externalId = source.ownerAddress === CUSTOMER ? "customer_12345" : undefined;
    return [[operation.id, { address: source.ownerAddress, externalId }] as const];
  });
  if (owned.length === 0) return Response.json({ data });
  return Response.json({ data: { ...data, ownerWallets: Object.fromEntries(owned) } });
}

/** Completed deposits into the reserve, newer than every treasury row: they fill a page. */
function reserveHistory(count: number): Operation[] {
  return Array.from({ length: count }, (_, index) =>
    depositFrom({ walletId: "cwlt_treasury" }, `reserve-${index}`, 10 + index)
  );
}

/** The API's row once a treasury withdrawal delivers. */
function completeWithdrawal(id: string) {
  server.operations = server.operations.map((operation) =>
    operation.id === id
      ? {
          ...operation,
          status: "completed",
          version: operation.version + 1,
          nextAction: null,
          result: delivered,
          updatedAt: at(9),
        }
      : operation
  );
}

/** Every request so far, as its path after the operations route and its query, page size aside. */
function requests(): string[] {
  return transport.mock.calls.map(([path]) => {
    const url = new URL(String(path), "https://dashboard.test");
    url.searchParams.delete("limit");
    url.searchParams.sort();
    return `${url.pathname.replace("/api/dashboard/operations", "")}?${url.searchParams}`;
  });
}

const counted = { seen: 0 };
/** The requests made since the last call, sorted. */
function newRequests(): string[] {
  const all = requests();
  const fresh = all.slice(counted.seen);
  counted.seen = all.length;
  return fresh.sort();
}

/** The shared feed's one poll: every active operation, and the newest history page. */
const FEED_POLL = ["?status=active", "?status=movement"];

function rowIds(): (string | undefined)[] {
  return [...document.querySelectorAll<HTMLElement>("tr[data-earn-movement-id]")].map(
    (row) => row.dataset.earnMovementId
  );
}

function rowText(id: string): string {
  return document.querySelector(`tr[data-earn-movement-id="${id}"]`)?.textContent ?? "";
}

/** Activity opened from its tab, not a "View in Earn" link. */
const NO_LINK: EarnActivityLink = { movementId: null, operation: undefined };

/** Activity as the holdings workspace mounts it: a pending row opens the one review dialog. */
function Activity() {
  const [reviewing, setReviewing] = useState<Operation | null>(null);
  return (
    <>
      <EarnMovements
        link={NO_LINK}
        onReview={setReviewing}
        positions={positions}
        shelf={[treasury, reserve]}
        strategies={[treasury, reserve]}
        wallets={wallets}
      />
      {reviewing ? (
        <EarnOperationReviewModal
          name="Treasury USDC"
          onClose={() => setReviewing(null)}
          operation={reviewing}
          rowId={reviewing.id}
          canAct
          shareMint={undefined}
        />
      ) : null}
    </>
  );
}

/** Runs timers (and the reads they start) forward. */
async function advance(ms: number) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

async function renderActivity() {
  const cache = new Map();
  render(
    <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => cache }}>
      <EnglishTestI18n>
        <Activity />
      </EnglishTestI18n>
    </SWRConfig>
  );
  await advance(0);
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  return {
    /** Opens Filter and picks one choice; at phone width every section lists in one panel. */
    choose: async (option: string) => {
      await user.click(screen.getByRole("button", { name: /^Filter/ }));
      await advance(0);
      await user.click(screen.getByRole("menuitemradio", { name: option }));
      await advance(0);
    },
    /** Opens Filter, pastes text into its Wallet search and presses Enter. */
    pasteWallet: async (text: string) => {
      await user.click(screen.getByRole("button", { name: /^Filter/ }));
      await advance(0);
      await user.click(screen.getByRole("textbox", { name: "Name or address" }));
      await user.paste(text);
      await user.keyboard("{Enter}");
      await advance(0);
    },
    /** Opens Filter and clears the one filter set: its Any is the one unchecked. */
    clear: async () => {
      await user.click(screen.getByRole("button", { name: /^Filter/ }));
      await advance(0);
      await user.click(screen.getByRole("menuitemradio", { name: "Any", checked: false }));
      await advance(0);
    },
    user,
  };
}

beforeEach(() => {
  // Testing Library settles each event on a zero-delay timer, so time also runs on its own; a
  // test's few real milliseconds stay far inside the poll and dedupe windows counted here.
  vi.useFakeTimers({ shouldAdvanceTime: true });
  // Keep the receipt-token discovery read out of the feed request counts.
  flags.earn = false;
  counted.seen = 0;
  server.operations = [
    deposit("depositing", "submitted", 6),
    withdrawal("leaving", "settling", 5),
    deposit("landed", "completed", 4, { result: delivered }),
    withdrawal("reserve-leaving", "settling", 3, "reserve-position"),
    depositFrom({ walletId: "cwlt_treasury" }, "reserve-landed", 2),
  ];
  transport = vi
    .spyOn(dashboardFetchModule, "dashboardRequest")
    .mockImplementation(async (path) => answer(path));
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function addCustomerDeposit() {
  server.operations.push(
    deposit("external", "submitted", 7, {
      resourceRef: { kind: "earn.movement", id: "external_move" },
      intent: {
        kind: "earn.deposit",
        strategyId: "reserve",
        source: { ownerAddress: CUSTOMER },
        amount: { mint: USDC, value: "3" },
      },
    })
  );
}

describe("Activity requests", () => {
  it("opens an Earn customer in place and preserves the filtered Activity entry for Back", async () => {
    flags.earn = true;
    addCustomerDeposit();
    const from = `/dashboard/prj_test_sandbox/markets/earn?tab=movements&scope=customers&activityWallet=${CUSTOMER}`;
    window.history.replaceState(null, "", from);
    await renderActivity();
    const customer = screen.getAllByRole("link", { name: "customer_12345" })[0];
    expect(fireEvent.click(customer)).toBe(false);
    const params = new URLSearchParams(window.location.search);
    expect(params.get("tab")).toBe("customers");
    expect(params.get("scope")).toBe("customers");
    expect(params.get("activityWallet")).toBe(CUSTOMER);
    expect(params.get("customers")).toBe("all");
    expect(params.get("customer")).toBe(CUSTOMER);
    window.history.back();
    await advance(20);
    expect(window.location.pathname + window.location.search).toBe(from);
  });

  it("isolates customer and all history from the treasury feed", async () => {
    flags.earn = true;
    addCustomerDeposit();
    await renderActivity();
    expect(rowIds()).not.toContain("external");
    expect(
      document.querySelector('tr[data-earn-movement-id="landed"] a[href$="/wallets/cwlt_treasury"]')
    ).not.toBeNull();
    expect(
      document.querySelector('tr[data-earn-movement-id="landed"] a[href$="/earn/treasury"]')
    ).not.toBeNull();
    for (const [name, count] of [
      ["Customers", 1],
      ["All", 6],
      ["Organization", 5],
    ] as const) {
      fireEvent.click(screen.getByRole("radio", { name }));
      await advance(0);
      expect(rowIds()).toHaveLength(count);
      expect(rowIds().includes("external")).toBe(name !== "Organization");
      if (name !== "Organization") {
        expect(rowText("external")).toContain("customer_12345");
        const customer = document.querySelector(
          'tr[data-earn-movement-id="external"] a[href*="tab=customers"]'
        );
        expect(customer?.getAttribute("href")).toContain(`customer=${CUSTOMER}`);
        expect(
          document.querySelector('tr[data-earn-movement-id="external"] a[href*="/wallets/"]')
        ).toBeNull();
      }
      if (name !== "Organization")
        expect(document.querySelector('[data-earn-activity-row="external"]')?.tagName).toBe("A");
      expect(new URLSearchParams(window.location.search).get("scope")).toBe(
        name === "Organization" ? null : name.toLowerCase()
      );
    }
  });
  it("updates only custody IDs already in All when the feed sees a withdrawal settle", async () => {
    await renderActivity();
    fireEvent.click(screen.getByRole("radio", { name: "All" }));
    await advance(0);
    const initial = rowIds();
    expect(initial).toContain("leaving");
    expect(rowText("leaving")).not.toContain("Withdrawn");
    newRequests();
    completeWithdrawal("leaving");
    server.operations.unshift(withdrawal("outside-page", "settling", 9));
    await advance(POLL_MS);
    expect(newRequests()).toEqual(FEED_POLL);
    expect(rowIds()).toEqual(initial);
    expect(rowText("leaving")).toContain("Withdrawn");
  });

  it("lists every movement from the feed's one poll, with no read per row", async () => {
    await renderActivity();

    expect(rowIds()).toEqual([
      "depositing",
      "leaving",
      "landed",
      "reserve-leaving",
      "reserve-landed",
    ]);
    expect(newRequests()).toEqual(FEED_POLL);
    await advance(POLL_MS);
    expect(newRequests()).toEqual(FEED_POLL);
    await advance(POLL_MS);
    expect(newRequests()).toEqual(FEED_POLL);
  });

  it("answers Withdrawal pending from the feed's active set without a read of its own", async () => {
    const { choose } = await renderActivity();
    newRequests();

    await choose("Withdrawal pending");
    expect(rowIds()).toEqual(["leaving", "reserve-leaving"]);
    expect(newRequests()).toEqual([]);
    await advance(POLL_MS);
    expect(newRequests()).toEqual(FEED_POLL);
  });

  it("reads a final word's history once, then only the feed polls", async () => {
    const { choose } = await renderActivity();
    newRequests();

    await choose("Deposited");
    expect(newRequests()).toEqual(["?kind=earn.deposit&status=completed"]);
    expect(rowIds()).toEqual(["landed", "reserve-landed"]);
    await advance(POLL_MS);
    expect(newRequests()).toEqual(FEED_POLL);
  });

  it("walks a strategy's active work once, and again only for active work no walk has seen", async () => {
    const { choose } = await renderActivity();
    newRequests();

    await choose("Treasury USDC");
    expect(newRequests()).toEqual([
      "?status=active&strategyId=treasury",
      "?status=movement&strategyId=treasury",
    ]);
    // The withdrawal names no strategy until SDP records it; the walk placed it.
    expect(rowIds()).toEqual(["depositing", "leaving", "landed"]);

    // It completes: the feed polls, nothing else reads, and the row takes its final word.
    server.operations = server.operations.map((operation) =>
      operation.id === "leaving"
        ? { ...operation, status: "completed", nextAction: null, result: delivered }
        : operation
    );
    await advance(POLL_MS);
    expect(newRequests()).toEqual(FEED_POLL);
    expect(rowIds()).toEqual(["depositing", "leaving", "landed"]);
    expect(rowText("leaving")).toContain("Withdrawn");

    // New active work the walks never saw: one walk places it.
    server.operations = [withdrawal("again", "settling", 7), ...server.operations];
    await advance(POLL_MS);
    expect(newRequests()).toEqual([...FEED_POLL, "?status=active&strategyId=treasury"].sort());
    expect(rowIds()).toEqual(["again", "depositing", "leaving", "landed"]);
  });

  it("keeps a movement that ends outside the feed's newest page in a strategy's list", async () => {
    server.operations = [...reserveHistory(50), withdrawal("old-exit", "settling", 0)];
    const { choose } = await renderActivity();
    newRequests();

    await choose("Treasury USDC");
    expect(newRequests()).toEqual([
      "?status=active&strategyId=treasury",
      "?status=movement&strategyId=treasury",
    ]);
    expect(rowIds()).toEqual(["old-exit"]);

    // It completes, older than the feed's history page: the shared observer resolves it.
    completeWithdrawal("old-exit");
    await advance(POLL_MS);
    await advance(1_000);
    expect(newRequests()).toEqual([...FEED_POLL, "?operationIds=old-exit"].sort());
    expect(rowText("old-exit")).toContain("Withdrawn");

    // The feed lets the ended row go; the strategy's history holds what the observer saw.
    await advance(POLL_MS);
    expect(newRequests()).toEqual(FEED_POLL);
    expect(rowIds()).toEqual(["old-exit"]);
    expect(rowText("old-exit")).toContain("Withdrawn");
  });

  it("hands a strategy's history what ended while its filter was off, with no read", async () => {
    server.operations = [...reserveHistory(50), withdrawal("old-exit", "settling", 0)];
    const { choose, clear } = await renderActivity();
    await choose("Treasury USDC");
    await clear();
    newRequests();

    completeWithdrawal("old-exit");
    await advance(POLL_MS);
    await advance(1_000);
    await advance(POLL_MS);
    expect(newRequests()).toEqual([...FEED_POLL, ...FEED_POLL, "?operationIds=old-exit"].sort());

    await choose("Treasury USDC");
    expect(newRequests()).toEqual([]);
    expect(rowIds()).toEqual(["old-exit"]);
    expect(rowText("old-exit")).toContain("Withdrawn");
  });

  it("finds a wallet's movements past the first page, and its work SDP has not recorded", async () => {
    server.operations = [
      ...reserveHistory(60),
      withdrawal("ops-leaving", "settling", 1, "position-never-read"),
      depositFrom({ walletId: "cwlt_ops" }, "ops-landed", 0),
    ];
    const { choose } = await renderActivity();
    // The feed's newest page is all Treasury's, and nothing on this row says whose it is.
    expect(rowIds()).not.toContain("ops-landed");
    newRequests();

    await choose("Operations 7xKXtg…osgAsU");
    expect(newRequests()).toEqual([
      "?status=active&walletId=cwlt_ops",
      "?status=movement&walletId=cwlt_ops",
    ]);
    expect(rowIds()).toEqual(["ops-leaving", "ops-landed"]);
    await advance(POLL_MS);
    expect(newRequests()).toEqual(FEED_POLL);
    expect(rowIds()).toEqual(["ops-leaving", "ops-landed"]);

    // The other wallet is another question, never the last one's answer.
    await choose("Treasury Treasu…111111");
    expect(newRequests()).toEqual([
      "?status=active&walletId=cwlt_treasury",
      "?status=movement&walletId=cwlt_treasury",
    ]);
    expect(rowIds()).toHaveLength(25);
    expect(rowIds()).not.toContain("ops-leaving");
  });

  it("opens on the wallet its URL names with that wallet's reads alone", async () => {
    server.operations.push(depositFrom({ walletId: "cwlt_ops" }, "ops-landed", 1));
    window.history.replaceState(null, "", "/?tab=movements&activityWallet=cwlt_ops");
    await renderActivity();
    expect(newRequests()).toEqual(
      [
        ...FEED_POLL,
        "?status=active&walletId=cwlt_ops",
        "?status=movement&walletId=cwlt_ops",
      ].sort()
    );
    expect(rowIds()).toEqual(["ops-landed"]);
  });

  it("narrows one wallet's movements by the filters beside it", async () => {
    server.operations.push(depositFrom({ walletId: "cwlt_ops" }, "ops-landed", 1));
    const { choose } = await renderActivity();
    await choose("Operations 7xKXtg…osgAsU");
    newRequests();

    await choose("Deposited");
    expect(newRequests()).toEqual([
      "?kind=earn.deposit&status=active&walletId=cwlt_ops",
      "?kind=earn.deposit&status=completed&walletId=cwlt_ops",
    ]);
    expect(rowIds()).toEqual(["ops-landed"]);
    await choose("Withdrawing");
    // The feed holds every active row, so only their wallet is asked for.
    expect(newRequests()).toEqual(["?kind=earn.withdraw&status=active&walletId=cwlt_ops"]);
    expect(rowIds()).toEqual([]);
  });

  it("finds a customer's wallet past the first page by its pasted address", async () => {
    const other = "HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH";
    server.operations = [
      ...Array.from({ length: 60 }, (_, index) =>
        depositFrom({ ownerAddress: other }, `other-${index}`, 1 + index)
      ),
      depositFrom({ ownerAddress: CUSTOMER }, "customers-first", 0),
    ];
    const { pasteWallet } = await renderActivity();
    fireEvent.click(screen.getByRole("radio", { name: "Customers" }));
    await advance(0);
    expect(rowIds()).toHaveLength(25);
    newRequests();

    await pasteWallet(` ${CUSTOMER}\n`);
    expect(newRequests()).toEqual([`?ownerAddress=${CUSTOMER}&scope=customers&status=movement`]);
    expect(rowIds()).toEqual(["customers-first"]);
    expect(rowText("customers-first")).toContain("customer_12345");
    await advance(POLL_MS);
    expect(newRequests()).toEqual(FEED_POLL);
  });

  it("drops a wallet as the asset owner changes, since the API refuses one of another's", async () => {
    server.operations.push(depositFrom({ ownerAddress: CUSTOMER }, "external", 8));
    const { choose } = await renderActivity();
    await choose("Treasury Treasu…111111");
    newRequests();

    fireEvent.click(screen.getByRole("radio", { name: "Customers" }));
    await advance(0);
    expect(newRequests()).toEqual(["?scope=customers&status=movement"]);
    await choose("customer_12345 9WzDXw…YtAWWM");
    expect(newRequests()).toEqual([`?ownerAddress=${CUSTOMER}&scope=customers&status=movement`]);

    // Organization's own answer is still in the browser's cache, unfiltered again.
    fireEvent.click(screen.getByRole("radio", { name: "Organization" }));
    await advance(0);
    expect(newRequests()).toEqual([]);
    expect(rowIds()).toEqual([
      "depositing",
      "leaving",
      "landed",
      "reserve-leaving",
      "reserve-landed",
    ]);
  });

  it("asks All for a custody wallet by its id, though its address was pasted", async () => {
    server.operations.push(
      depositFrom({ walletId: "cwlt_ops" }, "ops-landed", 1),
      depositFrom({ ownerAddress: CUSTOMER }, "external", 8)
    );
    const { pasteWallet } = await renderActivity();
    fireEvent.click(screen.getByRole("radio", { name: "All" }));
    await advance(0);
    newRequests();

    await pasteWallet("7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU");
    expect(newRequests()).toEqual(["?scope=all&status=movement&walletId=cwlt_ops"]);
    expect(rowIds()).toEqual(["ops-landed"]);
    await pasteWallet(CUSTOMER);
    expect(newRequests()).toEqual([`?ownerAddress=${CUSTOMER}&scope=all&status=movement`]);
    expect(rowIds()).toEqual(["external"]);
  });

  it("lets a filtered read land while the feed polls around it", async () => {
    const { choose } = await renderActivity();
    newRequests();
    // The Deposited read stays open past the feed's next poll.
    const held = Promise.withResolvers<void>();
    transport.mockImplementation(async (path) => {
      if (path.includes("status=completed")) await held.promise;
      return answer(path);
    });

    await choose("Deposited");
    await advance(POLL_MS);
    expect(newRequests()).toEqual([...FEED_POLL, "?kind=earn.deposit&status=completed"].sort());

    held.resolve();
    await advance(0);
    expect(rowIds()).toEqual(["landed", "reserve-landed"]);
    expect(newRequests()).toEqual([]);
  });

  it("re-reads the feed on focus, never Activity's filtered reads", async () => {
    const { choose } = await renderActivity();
    await choose("Treasury USDC");
    newRequests();

    await advance(POLL_MS);
    expect(newRequests()).toEqual(FEED_POLL);
    // SWR holds focus reads for 15 s from mount and dedupes for 10 s from the last read: this
    // lands past both and short of the next poll.
    await advance(11_000);
    fireEvent.focus(window);
    await advance(0);
    expect(newRequests()).toEqual(FEED_POLL);
  });

  it("opens a provider wait's review in one click and reads nothing more for it", async () => {
    const { user } = await renderActivity();
    newRequests();

    await user.click(screen.getByRole("button", { name: "Review Withdrawal, Treasury vault" }));
    await advance(0);
    expect(screen.getByRole("dialog", { name: "Withdrawal" })).toBeDefined();
    await advance(POLL_MS);
    expect(newRequests()).toEqual(FEED_POLL);
    await advance(POLL_MS);
    expect(newRequests()).toEqual(FEED_POLL);
  });

  it("watches SDP's own progress on an open review through the shared batch, never a read of its own", async () => {
    const { user } = await renderActivity();
    newRequests();

    await user.click(screen.getByRole("button", { name: "Review Deposit, Treasury USDC" }));
    await advance(3_000);
    expect(screen.getByRole("dialog", { name: "Deposit" })).toBeDefined();
    // The clock also runs on its own here, so count the batches loosely; the observer's suite
    // pins its one-second cadence.
    const batches = newRequests();
    expect(batches.length).toBeGreaterThanOrEqual(2);
    expect(new Set(batches)).toEqual(new Set(["?operationIds=depositing"]));
  });
});

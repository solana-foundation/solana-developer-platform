// @vitest-environment jsdom

import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { EarnCustomer } from "@sdp/types/earn-core";
import type { Operation } from "@sdp/types/operations";
import type { OrganizationRole } from "@sdp/types/roles";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { DashboardHeaderTabsTrailingContext } from "@/components/dashboard-header-tabs-context";
import * as dashboard from "@/lib/dashboard-fetch";
import { DASHBOARD_SWR_CONFIG } from "@/lib/dashboard-swr-config";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import {
  dashboardErrorResponse,
  sentDashboardRequests,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import {
  CUSTOMER_ADDRESS,
  customersSummaryResponse,
  OTHER_CUSTOMER_ADDRESS,
  testCustomerPosition,
  testCustomerRecord,
  testCustomersSummary,
  testEarnCustomer,
  testEarnCustomersPage,
  testStrategyCount,
} from "@/test/earn-customers";
import { testCancellation, testEarnOperation } from "@/test/earn-operations";
import { testEarnStrategy } from "@/test/earn-strategies";
import { startFakeClock } from "@/test/fake-clock";
import { EnglishI18n } from "@/test/i18n";
import { stubMatchMedia } from "@/test/media-queries";
import { required } from "@/test/required";
import { stubResizeObserver } from "@/test/resize-observer";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import type { EarnCustomersSummary } from "./earn-data";
import * as earnData from "./earn-data";
import { EmbeddedYieldDashboard } from "./embedded-yield-dashboard";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const ambient = vi.hoisted((): { role: OrganizationRole; environment: SdpEnvironment } => ({
  role: "member",
  environment: "sandbox",
}));
// The real module's other exports stay, so a token mark's optional workspace read finds none.
vi.mock("@/contexts/dashboard-workspace-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/dashboard-workspace-context")>()),
  useDashboardWorkspace: () => ({
    sdpEnvironment: ambient.environment,
    dashboardAccess: { role: ambient.role },
  }),
}));

const USDC = requiredWellKnownMint("USDC", "mainnet-beta");
const EURC = requiredWellKnownMint("EURC", "mainnet-beta");
const POSITIONS_PATH = "/api/dashboard/markets/earn/positions";
const CUSTOMERS_PATH = "/api/dashboard/markets/earn/customers";
const PREVIEW_LIMIT = "5";
const REFRESH_FAILED = "Could not refresh customer positions. Showing the last read.";
const HELD_EXCLUDES =
  "Includes funds deposited outside SDP. Excludes holdings in other currencies.";
const WALLET_DID_NOT_ANSWER =
  "This wallet did not answer the last read. Its value is withheld rather than counted as zero.";

type CustomersQuery = Record<string, string>;

const core = { ref: "core", label: "Core USDC", value: "5.91" };
const plus = { ref: "plus", label: "Plus USDC", value: "7.13" };
const euro = { ref: "euro", label: "Euro Yield", tokenMint: EURC };
const inEuro = { providerReference: "euro", label: "Euro Yield", tokenMint: EURC };
const inPlus = { providerReference: "plus", label: "Plus USDC" };
const holdsCore = testEarnCustomer({
  strategies: [testStrategyCount(core)],
  positions: [testCustomerPosition({ tokenValue: "5.91" })],
});
const holdsPlus = testEarnCustomer({
  ownerAddress: OTHER_CUSTOMER_ADDRESS,
  strategies: [testStrategyCount(plus)],
  positions: [testCustomerPosition({ ...inPlus, tokenValue: "7.13" })],
});

let tabRow: HTMLDivElement;
let fetchMock: Mock<typeof fetch>;

function strategyDefinition(ref: string, apy: string) {
  const strategy = testEarnStrategy({ id: `strategy_${ref}`, providerReference: ref });
  return { ...strategy, rate: { ...strategy.rate, value: apy } };
}

beforeEach(() => {
  stubMatchMedia();
  stubResizeObserver();
  ambient.role = "member";
  ambient.environment = "sandbox";
  tabRow = document.createElement("div");
  document.body.append(tabRow);
  vi.spyOn(earnData, "useEarnStrategies").mockReturnValue({
    strategies: [strategyDefinition("core", "0.04"), strategyDefinition("plus", "0.08")],
    isLoading: false,
    error: undefined,
    refresh: async () => {},
  });
  vi.spyOn(earnData, "useEarnCustomerTotals").mockReturnValue({
    status: "loading",
    totals: undefined,
  });
  vi.spyOn(earnDashboardClient, "operations").mockResolvedValue({
    operations: [],
    nextCursor: null,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  tabRow.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function listed(
  customers: EarnCustomer[],
  page?: Parameters<typeof testEarnCustomersPage>[1]
): Response {
  return Response.json({ data: testEarnCustomersPage(customers, page) });
}

function threePages({ cursor }: CustomersQuery): Response {
  if (cursor === undefined) return listed([holdsCore], { total: 59, nextCursor: "cursor_2" });
  if (cursor === "cursor_2") return listed([holdsPlus], { total: 59, nextCursor: "cursor_3" });
  if (cursor === "cursor_3") {
    return listed([testEarnCustomer({ reference: "customer_3" })], { total: 59 });
  }
  throw new Error(`Unexpected cursor ${cursor}`);
}

function renderCustomers({
  summary,
  customers = () => listed([holdsCore]),
  search = "",
}: {
  summary: EarnCustomersSummary | (() => Response | Promise<Response>);
  customers?: (query: CustomersQuery) => Response | Promise<Response>;
  search?: string;
}) {
  window.history.replaceState(null, "", `/${search}`);
  fetchMock = stubDashboardFetch(({ path }) => {
    const url = new URL(path, window.location.origin);
    switch (url.pathname) {
      case POSITIONS_PATH:
        return typeof summary === "function" ? summary() : customersSummaryResponse(summary);
      case CUSTOMERS_PATH:
        return customers(Object.fromEntries(url.searchParams));
      default:
        throw new Error(`Unexpected request to ${path}`);
    }
  });
  return render(
    <SWRConfig value={{ ...DASHBOARD_SWR_CONFIG, provider: () => new Map() }}>
      <EnglishI18n>
        <DashboardHeaderTabsTrailingContext.Provider value={tabRow}>
          <EmbeddedYieldDashboard integrationHref="/dashboard/markets/earn?tab=integration" />
        </DashboardHeaderTabsTrailingContext.Provider>
      </EnglishI18n>
    </SWRConfig>
  );
}

function customersReads(): CustomersQuery[] {
  return sentDashboardRequests(fetchMock)
    .map(({ path }) => new URL(path, window.location.origin))
    .filter(({ pathname }) => pathname === CUSTOMERS_PATH)
    .map(({ searchParams }) => Object.fromEntries(searchParams));
}
const previewReads = () => customersReads().filter(({ limit }) => limit === PREVIEW_LIMIT);
const listReads = () => customersReads().filter(({ limit }) => limit !== PREVIEW_LIMIT);
const summaryReads = () =>
  sentDashboardRequests(fetchMock).filter(({ path }) => path.startsWith(POSITIONS_PATH));
const expectLastListRead = (query: CustomersQuery) =>
  waitFor(() => expect(listReads().at(-1)).toEqual(query));

async function reading(label: string): Promise<string | null> {
  const heading = await screen.findByText(label);
  const figure =
    heading.tagName === "H2" ? heading.nextElementSibling : heading.previousElementSibling;
  return required(figure).textContent;
}

const listSkeleton = () => document.querySelector('[data-earn-loading="customer-wallets"]');
const walletTable = () => within(screen.getByRole("table", { name: "By wallet" }));
const findWalletTable = async () => within(await screen.findByRole("table", { name: "By wallet" }));
const findWallet = (address: string) =>
  waitFor(() => walletTable().getByRole("button", { name: address }));

function walletCells(table: Awaited<ReturnType<typeof findWalletTable>>) {
  return table
    .getAllByRole("row")
    .slice(1)
    .map((row) =>
      within(row)
        .getAllByRole("cell")
        .slice(1)
        .map((cell) => cell.textContent)
    );
}

async function openStrategy(name: string) {
  const trigger = await screen.findByRole("button", { name: new RegExp(`^${name}`) });
  fireEvent.click(trigger);
  const panel = document.getElementById(required(trigger.getAttribute("aria-controls")));
  return { trigger, preview: within(required(panel)) };
}

async function openBreakdown() {
  fireEvent.click(await screen.findByRole("radio", { name: "Breakdown" }));
  const figure = screen.getByRole("figure", { name: "Customer value by strategy" });
  return {
    ring: figure.querySelector("svg + span"),
    rows: within(figure)
      .getAllByRole("listitem")
      .map((row) => row.textContent),
  };
}

const searchBox = () =>
  screen.getByRole("searchbox", { name: "Search customer wallet address or reference" });
const searchFor = (value: string) => fireEvent.change(searchBox(), { target: { value } });
const readAgain = () =>
  fireEvent.click(within(tabRow).getByRole("button", { name: "Read customer positions again" }));
const nextPage = async () =>
  fireEvent.click(await screen.findByRole("button", { name: "Next page" }));

async function filterByStrategy(name: string) {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /^Filter/ }));
  await user.click(await screen.findByRole("menuitem", { name: /^Strategy/ }));
  fireEvent.click(await screen.findByRole("menuitemradio", { name }));
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
}

describe("Customers readings and strategies", () => {
  it("shows the active view's totals, its strategies and its wallets in the API's order", async () => {
    renderCustomers({
      summary: testCustomersSummary(
        [
          { ...core, value: "1", walletCount: 2, positionCount: 2 },
          { ...plus, value: "3" },
        ],
        { active: { walletCount: 2, earned: [{ tokenMint: USDC, value: "0.03" }] } }
      ),
      customers: () =>
        listed([
          testEarnCustomer({
            strategies: [testStrategyCount(core)],
            positions: [testCustomerPosition({ tokenValue: "0.25" })],
          }),
          testEarnCustomer({
            ownerAddress: OTHER_CUSTOMER_ADDRESS,
            strategies: [testStrategyCount(core), testStrategyCount(plus)],
            positions: [
              testCustomerPosition({ tokenValue: "0.75" }),
              testCustomerPosition({ ...inPlus, tokenValue: "3" }),
            ],
          }),
        ]),
    });

    expect(walletCells(await findWalletTable())).toEqual([
      ["Core USDC", "1", "0.25 USDC"],
      ["Core USDC, Plus USDC", "2", "3.75 USDC"],
    ]);
    expect(await reading("Customer wallets")).toBe("2");
    expect(
      screen.getByRole("button", { name: /full balance in that strategy.*deposits outside SDP/ })
    ).toBeTruthy();
    expect(await reading("Open positions")).toBe("3");
    expect(await reading("Wallet holdings")).toBe("$4.00");
    expect(
      screen.getByRole("button", { name: "Includes funds deposited outside SDP." })
    ).toBeTruthy();
    expect(await reading("est. APY")).toBe("7.0%");
    expect(await reading("Est. earnings")).toBe("+$0.03");
    const larger = screen.getByRole("button", { name: /^Plus USDC/ });
    const smaller = screen.getByRole("button", { name: /^Core USDC/ });
    expect(larger.compareDocumentPosition(smaller)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(larger.textContent).toBe("Plus USDC1 wallet1 position3.00 USDC");
    expect(screen.queryByText(/Some customer wallet details are missing/)).toBeNull();
  });

  it("names the strategies the API returns for a wallet, even where it holds none of them", async () => {
    renderCustomers({
      summary: testCustomersSummary([core]),
      customers: () =>
        listed([
          testEarnCustomer({ strategies: [testStrategyCount(core), testStrategyCount(plus)] }),
        ]),
    });

    expect(walletCells(await findWalletTable())).toEqual([["Core USDC, Plus USDC", "0", "0.00"]]);
  });

  it("shows what exited customers earned in Closed, and zero for what they hold", async () => {
    renderCustomers({
      summary: testCustomersSummary([core], {
        closed: {
          walletCount: 1,
          earned: [{ tokenMint: USDC, value: "-0.000002" }],
          strategies: [testStrategyCount(plus)],
        },
      }),
      customers: () => listed([testEarnCustomer({ strategies: [testStrategyCount(plus)] })]),
    });
    fireEvent.click(await screen.findByRole("radio", { name: "Closed" }));

    await waitFor(() => expect(walletCells(walletTable())).toEqual([["Plus USDC", "0", "0.00"]]));
    expect(await reading("Customer wallets")).toBe("1");
    expect(await reading("Open positions")).toBe("0");
    expect(await reading("Wallet holdings")).toBe("$0.00");
    expect(await reading("est. APY")).toBe("—");
    expect(await reading("Est. earnings")).toBe("≈$0.00");
    expect(
      screen.getByRole("button", {
        name: /Estimated lifetime earnings from SDP deposits are −\$0\.000002, including closed positions\./,
      })
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Plus USDC/ }).textContent).toBe(
      "Plus USDC1 wallet0 positions0.00"
    );
    expect(screen.queryByRole("button", { name: /^Core USDC/ })).toBeNull();
  });

  it("states a non-dollar holding by its ticker and leaves it out of the dollar total", async () => {
    renderCustomers({
      summary: testCustomersSummary([core, { ...euro, value: "0.004" }]),
      customers: () =>
        listed([
          testEarnCustomer({
            strategies: [testStrategyCount(core), testStrategyCount(euro)],
            positions: [
              testCustomerPosition({ tokenValue: "5.91" }),
              testCustomerPosition({ ...inEuro, tokenValue: "0.004" }),
            ],
          }),
        ]),
    });

    expect(walletCells(await findWalletTable())).toEqual([
      ["Core USDC, Euro Yield", "2", "5.91 USDC, <0.01 EURC"],
    ]);
    expect(await reading("Wallet holdings")).toBe("$5.91");
    expect(screen.getByRole("button", { name: HELD_EXCLUDES })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Euro Yield/ }).textContent).toBe(
      "Euro Yield1 wallet1 position<0.01 EURC"
    );
    const { rows, ring } = await openBreakdown();
    expect(ring?.textContent).toBe("$5.91");
    expect(rows).toEqual([
      "Core USDC1 wallet · 1 position$5.91100.0%",
      "Euro Yield1 wallet · 1 position<0.01 EURC",
    ]);
  });

  it("keeps the dollar total when only a position in another currency is unread", async () => {
    renderCustomers({ summary: testCustomersSummary([core, euro]) });

    const { rows, ring } = await openBreakdown();
    expect(await reading("Wallet holdings")).toBe("$5.91");
    expect(screen.getByRole("button", { name: HELD_EXCLUDES })).toBeTruthy();
    expect(ring?.textContent).toBe("$5.91");
    expect(rows.at(-1)).toBe("Euro Yield1 wallet · 1 positionCould not read");
  });

  it("draws no dollar total while nothing held is in dollars", async () => {
    renderCustomers({ summary: testCustomersSummary([{ ...euro, value: "4" }]) });

    const { rows, ring } = await openBreakdown();
    expect(await reading("Wallet holdings")).toBe("—");
    expect(
      screen.getByRole("button", {
        name: "A dollar total requires positions denominated in dollar stablecoins.",
      })
    ).toBeTruthy();
    expect(ring).toBeNull();
    expect(rows).toEqual(["Euro Yield1 wallet · 1 position4.00 EURC"]);
  });

  it("withholds every total an unread position is part of, and keeps the counts", async () => {
    const partlyRead = testEarnCustomer({
      ownerAddress: OTHER_CUSTOMER_ADDRESS,
      strategies: [testStrategyCount(core), testStrategyCount(plus)],
      positions: [
        testCustomerPosition({ tokenValue: undefined }),
        testCustomerPosition({ ...inPlus, tokenValue: "7.13" }),
      ],
    });
    renderCustomers({
      summary: testCustomersSummary(
        [{ ...core, value: undefined, walletCount: 2, positionCount: 2 }, plus],
        { active: { walletCount: 2 } }
      ),
      customers: ({ providerReference }) =>
        listed(providerReference === "plus" ? [partlyRead] : [holdsCore, partlyRead]),
    });

    expect(walletCells(await findWalletTable())).toEqual([
      ["Core USDC", "1", "5.91 USDC"],
      ["Core USDC, Plus USDC", "2", "Could not read"],
    ]);
    expect(await reading("Wallet holdings")).toBe("Could not read");
    expect(await reading("Customer wallets")).toBe("2");
    expect(
      screen.getByText("Some customer wallet details are missing. Refresh to try again.")
    ).toBeTruthy();

    const unread = await openStrategy("Core USDC");
    expect(await unread.preview.findByText(WALLET_DID_NOT_ANSWER)).toBeTruthy();
    expect(within(unread.trigger).getByText("Could not read")).toBeTruthy();
    const read = await openStrategy("Plus USDC");
    expect(await read.preview.findByText("7.13")).toBeTruthy();
    expect(screen.queryByText(WALLET_DID_NOT_ANSWER)).toBeNull();
    expect(unread.trigger.getAttribute("aria-expanded")).toBe("false");

    // No ring: Plus is not 100% of what is held, so each strategy states its amount.
    const { rows, ring } = await openBreakdown();
    expect(ring).toBeNull();
    expect(rows).toEqual([
      "Plus USDC1 wallet · 1 position7.13 USDC",
      "Core USDC2 wallets · 2 positionsCould not read",
    ]);
  });

  it("previews an open strategy's newest wallets with only what each holds there", async () => {
    renderCustomers({
      summary: testCustomersSummary([{ ...core, walletCount: 7 }]),
      customers: () =>
        listed([
          testEarnCustomer({
            reference: "customer_1",
            positions: [
              testCustomerPosition({ tokenValue: "3" }),
              testCustomerPosition({ ...inPlus, tokenValue: "4" }),
            ],
          }),
          testEarnCustomer({
            ownerAddress: OTHER_CUSTOMER_ADDRESS,
            positions: [testCustomerPosition({ tokenValue: "5" })],
          }),
        ]),
    });

    const { preview } = await openStrategy("Core USDC");
    expect(await preview.findByText("Newest 2 of 7")).toBeTruthy();
    expect(preview.getAllByText(/^\d\.\d\d$/).map((amount) => amount.textContent)).toEqual([
      "3.00",
      "5.00",
    ]);
    expect(preview.getByRole("button", { name: `customer_1 (${CUSTOMER_ADDRESS})` })).toBeTruthy();
    expect(preview.getByRole("link", { name: "Open the strategy" }).getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/markets/earn/strategy_core"
    );
    expect(previewReads()[0]).toEqual({
      view: "active",
      provider: "kamino",
      providerReference: "core",
      limit: PREVIEW_LIMIT,
    });
  });

  it("says when an open strategy's wallets could not be read, or refreshed over the last read", async () => {
    startFakeClock();
    let failing = true;
    renderCustomers({
      summary: testCustomersSummary([core]),
      customers: ({ limit }) =>
        failing && limit === PREVIEW_LIMIT
          ? dashboardErrorResponse(500, "read failed")
          : listed([holdsCore]),
    });

    const { preview } = await openStrategy("Core USDC");
    expect(await preview.findByText("Couldn’t load Earn")).toBeTruthy();
    failing = false;
    fireEvent.click(preview.getByRole("button", { name: "Read customer positions again" }));
    expect(await preview.findByText("5.91")).toBeTruthy();
    expect(preview.queryByText(REFRESH_FAILED)).toBeNull();

    failing = true;
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(await preview.findByText(REFRESH_FAILED)).toBeTruthy();
    expect(preview.getByText("5.91")).toBeTruthy();
  });
});

describe("Customers by wallet", () => {
  it("lists the wallets while the summary loads and when it fails, and offers to retry it", async () => {
    const answers = Promise.withResolvers<void>();
    let failing = true;
    renderCustomers({
      summary: async () => {
        await answers.promise;
        return failing
          ? dashboardErrorResponse(500, "read failed")
          : customersSummaryResponse(testCustomersSummary([core]));
      },
    });
    expect(await findWallet(CUSTOMER_ADDRESS)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    answers.resolve();
    const failure = within(await screen.findByRole("alert"));
    expect(failure.getByText("Couldn’t load Earn")).toBeTruthy();
    expect(
      failure.getByText("Customer positions could not be read. Nothing was changed.")
    ).toBeTruthy();
    expect(walletTable().getByRole("button", { name: CUSTOMER_ADDRESS })).toBeTruthy();
    expect(tabRow.querySelector("time")).toBeNull();

    failing = false;
    fireEvent.click(failure.getByRole("button", { name: "Try again" }));
    expect(await reading("Wallet holdings")).toBe("$5.91");
  });

  it("pages forward with the cursor each answer gives and back through the ones it used, by itself from a page that emptied", async () => {
    let emptied = false;
    renderCustomers({
      summary: testCustomersSummary([core]),
      customers: (query) =>
        emptied && query.cursor === "cursor_3" ? listed([], { total: 50 }) : threePages(query),
    });
    const showsPage = async (page: number, wallet: string) => {
      expect(await findWallet(wallet)).toBeTruthy();
      expect(await screen.findByText(`Page ${page} of 3`)).toBeTruthy();
    };
    const previousPage = () =>
      fireEvent.click(screen.getByRole("button", { name: "Previous page" }));

    await showsPage(1, CUSTOMER_ADDRESS);
    expect(listReads()[0]).toEqual({ view: "active", limit: "25" });
    await nextPage();
    await showsPage(2, OTHER_CUSTOMER_ADDRESS);
    await nextPage();
    await showsPage(3, `customer_3 (${CUSTOMER_ADDRESS})`);
    expect(screen.getByRole("button", { name: "Next page" }).hasAttribute("disabled")).toBe(true);
    previousPage();
    await showsPage(2, OTHER_CUSTOMER_ADDRESS);
    await nextPage();
    await showsPage(3, `customer_3 (${CUSTOMER_ADDRESS})`);

    emptied = true;
    readAgain();
    await showsPage(2, OTHER_CUSTOMER_ADDRESS);
    expect(screen.queryByText("No wallets in this view")).toBeNull();
    previousPage();
    await showsPage(1, CUSTOMER_ADDRESS);
  });

  it.each<{ change: string; make: () => Promise<void>; asks: CustomersQuery }>([
    {
      change: "the view",
      make: async () => {
        fireEvent.click(screen.getByRole("radio", { name: "All" }));
      },
      asks: { view: "all", limit: "25" },
    },
    {
      change: "the strategy",
      make: () => filterByStrategy("Plus USDC"),
      asks: { view: "active", provider: "kamino", providerReference: "plus", limit: "25" },
    },
    {
      change: "the strategy and back",
      make: async () => {
        await filterByStrategy("Plus USDC");
        await filterByStrategy("All strategies");
      },
      asks: { view: "active", limit: "25" },
    },
    {
      change: "the search",
      make: async () => {
        searchFor("Tide ");
      },
      asks: { view: "active", search: "Tide", limit: "25" },
    },
    {
      change: "the page size",
      make: async () => {
        const user = userEvent.setup();
        await user.click(screen.getByRole("combobox", { name: "Rows per page" }));
        await user.click(await screen.findByRole("option", { name: "50 rows" }));
      },
      asks: { view: "active", limit: "50" },
    },
  ])("starts again at the first page after a change of $change", async ({ make, asks }) => {
    renderCustomers({ summary: testCustomersSummary([core, plus]), customers: threePages });
    await nextPage();
    expect(await screen.findByText("Page 2 of 3")).toBeTruthy();

    await make();
    await waitFor(() => expect(listReads()).toContainEqual(asks));
    expect(await screen.findByText(/^Page 1 of/)).toBeTruthy();
  });

  it("offers neither pages nor a page size while one page holds every wallet", async () => {
    renderCustomers({
      summary: testCustomersSummary([core]),
      customers: () => listed([holdsCore], { total: 25 }),
    });

    await findWalletTable();
    expect(screen.queryByRole("combobox", { name: "Rows per page" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Next page" })).toBeNull();
  });

  it("shows only the rows its view, strategy and search name, keeping the last and the page count between pages", async () => {
    let read = Promise.withResolvers<EarnCustomer>();
    renderCustomers({
      summary: testCustomersSummary([core, plus], {
        closed: { walletCount: 1, strategies: [testStrategyCount(core)] },
      }),
      customers: async () => listed([await read.promise], { total: 59, nextCursor: "cursor_2" }),
    });
    const lands = async (customer: EarnCustomer) => {
      read.resolve(customer);
      expect(await findWallet(customer.ownerAddress)).toBeTruthy();
      expect(listSkeleton()).toBeNull();
      read = Promise.withResolvers();
    };
    const loads = async () => {
      await waitFor(() => expect(listSkeleton()).not.toBeNull());
      expect(required(listSkeleton()).closest('[aria-busy="true"]')).not.toBeNull();
      expect(screen.queryByRole("table", { name: "By wallet" })).toBeNull();
    };

    await loads();
    await lands(holdsCore);
    await nextPage();
    await expectLastListRead({ view: "active", cursor: "cursor_2", limit: "25" });
    expect(walletTable().getByRole("button", { name: CUSTOMER_ADDRESS })).toBeTruthy();
    expect(listSkeleton()).toBeNull();
    expect(screen.getByText("Page 2 of 3")).toBeTruthy();
    const arrows = () =>
      ["Previous page", "Next page"].map((name) =>
        screen.getByRole("button", { name }).hasAttribute("disabled")
      );
    expect(arrows()).toEqual([true, true]);
    await lands(holdsPlus);
    expect(arrows()).toEqual([false, false]);

    await filterByStrategy("Plus USDC");
    await loads();
    await lands(holdsCore);
    searchFor("Tide");
    await loads();
    await lands(holdsPlus);
    fireEvent.click(screen.getByRole("radio", { name: "Closed" }));
    await loads();
    await lands(holdsCore);
    expect(listReads().at(-1)).toEqual({ view: "closed", limit: "25" });
  });

  it("says a new filter's read failed instead of showing the last rows, and retries it", async () => {
    let failing = true;
    renderCustomers({
      summary: testCustomersSummary([core, plus]),
      customers: ({ search }) => {
        if (search === undefined) return listed([holdsCore]);
        return failing ? dashboardErrorResponse(500, "read failed") : listed([holdsPlus]);
      },
    });
    await findWalletTable();

    searchFor("7wyp");
    const failure = within(await screen.findByRole("alert"));
    expect(failure.getByText("Couldn’t load Earn")).toBeTruthy();
    expect(screen.queryByRole("table", { name: "By wallet" })).toBeNull();
    expect(screen.queryByText(REFRESH_FAILED)).toBeNull();
    expect(await reading("Wallet holdings")).toBe("$13.04");
    failing = false;
    fireEvent.click(failure.getByRole("button", { name: "Try again" }));
    expect(
      (await findWalletTable()).getByRole("button", { name: OTHER_CUSTOMER_ADDRESS })
    ).toBeTruthy();
  });

  it("says when no wallet matches, and clears only the search from there", async () => {
    renderCustomers({
      summary: testCustomersSummary([core, plus]),
      customers: ({ search, providerReference }) => {
        if (search !== undefined) return listed([]);
        return listed(providerReference === "plus" ? [holdsPlus] : [holdsCore]);
      },
    });
    await findWalletTable();
    await filterByStrategy("Plus USDC");
    await findWallet(OTHER_CUSTOMER_ADDRESS);

    searchFor("nope");
    expect(await screen.findByText("Nothing matches")).toBeTruthy();
    expect(screen.queryByRole("table", { name: "By wallet" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Clear the search" }));
    expect(searchBox()).toHaveProperty("value", "");
    expect(walletTable().getByRole("button", { name: OTHER_CUSTOMER_ADDRESS })).toBeTruthy();
  });

  it("keeps filtering by a strategy that left the summary until the filter is cleared", async () => {
    const user = userEvent.setup();
    let gone = false;
    renderCustomers({
      summary: () => customersSummaryResponse(testCustomersSummary(gone ? [core] : [core, plus])),
      customers: ({ providerReference }) => {
        if (providerReference !== "plus") return listed([holdsCore]);
        return listed(gone ? [] : [holdsPlus]);
      },
    });
    await findWalletTable();
    await filterByStrategy("Plus USDC");
    await findWallet(OTHER_CUSTOMER_ADDRESS);

    gone = true;
    readAgain();
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Plus USDC/ })).toBeNull());
    expect(await screen.findByText("Nothing matches")).toBeTruthy();
    await expectLastListRead({
      view: "active",
      provider: "kamino",
      providerReference: "plus",
      limit: "25",
    });
    await user.click(screen.getByRole("button", { name: /^Filter/ }));
    expect(await screen.findByRole("menuitem", { name: /^Strategy.*Plus USDC$/ })).toBeTruthy();
    await user.keyboard("{Escape}");

    fireEvent.click(await screen.findByRole("button", { name: /^Clear/ }));
    expect(await findWallet(CUSTOMER_ADDRESS)).toBeTruthy();
  });

  it("searches once typing stops, and shows every wallet between a cleared search and the next", async () => {
    renderCustomers({
      summary: testCustomersSummary([core]),
      customers: ({ search }) => {
        if (search === undefined) return listed([holdsCore]);
        return listed(search === "b" ? [holdsPlus] : []);
      },
    });
    await findWalletTable();
    for (const typed of ["a", "ab"]) searchFor(typed);
    await screen.findByText("Nothing matches");

    fireEvent.click(screen.getByRole("button", { name: "Clear wallet search" }));
    searchFor("b");
    expect(walletTable().getByRole("button", { name: CUSTOMER_ADDRESS })).toBeTruthy();

    expect(await findWallet(OTHER_CUSTOMER_ADDRESS)).toBeTruthy();
    expect([...new Set(listReads().map(({ search }) => search))]).toEqual([undefined, "ab", "b"]);
  });

  it("shows all of an open strategy's wallets from the first page at every press, without the search", async () => {
    renderCustomers({
      summary: testCustomersSummary([{ ...core, walletCount: 59 }, plus]),
      customers: threePages,
    });
    await findWalletTable();
    searchFor("Tide");
    await expectLastListRead({ view: "active", search: "Tide", limit: "25" });

    const { preview } = await openStrategy("Core USDC");
    const showAll = await preview.findByRole("button", { name: "Show all 59" });
    fireEvent.click(showAll);

    expect(document.activeElement?.textContent).toBe("By wallet");
    expect(searchBox()).toHaveProperty("value", "");
    await expectLastListRead({
      view: "active",
      provider: "kamino",
      providerReference: "core",
      limit: "25",
    });

    await nextPage();
    expect(await screen.findByText("Page 2 of 3")).toBeTruthy();
    fireEvent.click(showAll);
    expect(await screen.findByText("Page 1 of 3")).toBeTruthy();
  });

  it("restores the search, strategy and page after a visit to a wallet", async () => {
    const search = "?tab=customers&customers=all";
    renderCustomers({
      summary: testCustomersSummary([core, plus]),
      customers: (query) =>
        query.providerReference === "plus" ? threePages(query) : listed([holdsCore]),
      search,
    });
    await findWalletTable();
    await filterByStrategy("Plus USDC");
    searchFor("Target");
    await waitFor(() => expect(listReads().at(-1)?.search).toBe("Target"));
    await nextPage();
    const secondPage = () => findWallet(OTHER_CUSTOMER_ADDRESS);

    fireEvent.click(await secondPage());
    expect(window.location.search).toBe(`${search}&customer=${OTHER_CUSTOMER_ADDRESS}`);
    window.history.back();
    fireEvent.click(await secondPage());
    fireEvent.click(screen.getByRole("button", { name: "Back to customers" }));

    expect(await secondPage()).toBeTruthy();
    expect(window.location.search).toBe(search);
    expect(searchBox()).toHaveProperty("value", "Target");
  });

  it("shortens the search's placeholder on a phone", async () => {
    stubMatchMedia((query) => query === "(max-width: 767px)");
    renderCustomers({ summary: testCustomersSummary([core]) });

    expect((await screen.findByRole("searchbox")).getAttribute("placeholder")).toBe("Search");
  });

  it("says a failed copy until the next press copies the address", async () => {
    const user = userEvent.setup();
    renderCustomers({ summary: testCustomersSummary([core]) });
    const table = await findWalletTable();
    const copy = () =>
      table.getByRole("button", { name: `Copy wallet address ${CUSTOMER_ADDRESS}` });
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("Denied"));

    await user.click(copy());
    expect(table.getByRole("status").textContent).toBe("Could not copy the wallet address.");
    expect(copy().getAttribute("title")).toBe("Could not copy the wallet address.");

    await user.click(copy());
    expect(table.getByRole("status").textContent).toBe("Wallet address copied.");
    expect(copy().getAttribute("title")).toBeNull();
    await expect(navigator.clipboard.readText()).resolves.toBe(CUSTOMER_ADDRESS);
  });
});

describe("Customers without wallets or a fresh read", () => {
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
  ] as const)("gives a $env project with no customers one link to Embed", async (row) => {
    ambient.environment = row.env;
    renderCustomers({ summary: testCustomersSummary([]) });

    expect(await screen.findByText(row.title)).toBeTruthy();
    expect(screen.getByText(row.line)).toBeTruthy();
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "/dashboard/prj_test_sandbox/markets/earn?tab=integration",
    ]);
    expect(screen.queryByText("By wallet")).toBeNull();
  });

  it("says a view has no wallets while another view has some", async () => {
    renderCustomers({
      summary: testCustomersSummary([], { all: { walletCount: 1 } }),
      customers: () => listed([]),
    });

    await waitFor(() => expect(screen.queryByText("By wallet")).toBeNull());
    expect(screen.getByText("No wallets in this view")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open Embed" })).toBeNull();
  });

  it("reads the summary and the list again from the tab row, keeping the last read if one fails", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-08T12:00:00Z") });
    let failing = false;
    renderCustomers({
      summary: () =>
        failing
          ? dashboardErrorResponse(500, "read failed")
          : customersSummaryResponse(testCustomersSummary([core])),
    });
    await findWalletTable();
    const readTime = () => tabRow.querySelector("time")?.dateTime;
    await waitFor(() => expect(readTime()).toBe("2026-12-08T12:00:00.000Z"));

    failing = true;
    vi.setSystemTime(new Date("2026-12-08T12:05:00Z"));
    readAgain();

    expect(await screen.findByText(REFRESH_FAILED)).toBeTruthy();
    await waitFor(() => expect(listReads()).toHaveLength(2));
    expect(await reading("Wallet holdings")).toBe("$5.91");
    expect(readTime()).toBe("2026-12-08T12:00:00.000Z");
  });

  it.each([
    { place: "the list", search: "?tab=customers", kept: findWalletTable },
    {
      place: "a customer's page",
      search: `?tab=customers&customer=${CUSTOMER_ADDRESS}`,
      kept: () => screen.findByText("Veda · Closed"),
    },
  ])("keeps the last read of $place under a warning until a later one succeeds", async (row) => {
    startFakeClock();
    let failing = false;
    renderCustomers({
      summary: testCustomersSummary([core]),
      customers: () =>
        failing ? dashboardErrorResponse(500, "read failed") : listed([exitedCustomer]),
      search: row.search,
    });
    await row.kept();
    expect(screen.queryByText(REFRESH_FAILED)).toBeNull();

    failing = true;
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(await screen.findByText(REFRESH_FAILED)).toBeTruthy();
    expect(await row.kept()).toBeTruthy();

    failing = false;
    await act(() => vi.advanceTimersByTimeAsync(11_000));
    await waitFor(() => expect(screen.queryByText(REFRESH_FAILED)).toBeNull());
    expect(await row.kept()).toBeTruthy();
  });
});

const exitedRecords = [
  testCustomerRecord({
    id: "Steakhouse",
    providerReference: "Steakhouse",
    label: "Steakhouse",
    deposits: "3",
    withdrawals: "3",
  }),
  testCustomerRecord({
    id: "Veda",
    providerReference: "Veda",
    label: "Veda",
    deposits: "2",
    withdrawals: "1.999998",
    earned: "-0.000002",
  }),
];
const exitedCustomer = testEarnCustomer({
  reference: "customer_12345",
  status: "closed",
  history: exitedRecords,
});

function renderCustomer(customer: () => EarnCustomer[] | Promise<EarnCustomer[]>) {
  return renderCustomers({
    summary: testCustomersSummary([core]),
    customers: async () => listed(await customer()),
    search: `?tab=customers&customer=${CUSTOMER_ADDRESS}`,
  });
}

const findCustomerAddress = () => screen.findByRole("link", { name: CUSTOMER_ADDRESS });

function customerOperations(): Operation[] {
  const source = { ownerAddress: CUSTOMER_ADDRESS };
  return ["3", "1.999998", "2", "3"].map((value, i): Operation => {
    const strategyId = i === 0 || i === 3 ? "Steakhouse" : "Veda";
    const amount = { mint: USDC, value };
    const intent: Operation["intent"] =
      i < 2
        ? { kind: "earn.withdraw", positionId: strategyId, amount: { kind: "all" } }
        : { kind: "earn.deposit", source, strategyId, amount };
    return testEarnOperation({
      id: `op_${i}`,
      kind: intent.kind,
      intent,
      resourceRef: { kind: "earn.movement", id: `movement_${i}` },
      result: {
        positionId: strategyId,
        strategyId,
        source,
        signature: `signature_${i}`,
        settledAmount: amount,
        settlementOutcome: "delivered",
      },
      createdAt: `2026-09-02T1${3 - i}:00:00.000Z`,
    });
  });
}

describe("Customer detail", () => {
  it("reads one exited wallet and pages its operations, without the project's summary", async () => {
    const operations = vi
      .spyOn(earnDashboardClient, "operations")
      .mockResolvedValueOnce({ operations: customerOperations(), nextCursor: "next" })
      .mockResolvedValue({ operations: [], nextCursor: null });
    renderCustomer(() => [exitedCustomer]);

    expect(await screen.findByText("$4.999998")).toBeTruthy();
    expect(screen.getByText("$5.00")).toBeTruthy();
    expect(await reading("est. APY")).toBe("—");
    expect(await reading("Est. earnings")).toBe("≈$0.00");
    expect(
      screen.getByRole("button", {
        name: /Estimated lifetime earnings from SDP deposits are −\$0\.000002, including closed positions\./,
      })
    ).toBeTruthy();
    expect(screen.getByText(/customer_12345/)).toBeTruthy();
    expect(screen.getByText("Veda · Closed")).toBeTruthy();
    expect(customersReads()[0]).toEqual({
      view: "all",
      ownerAddress: CUSTOMER_ADDRESS,
      limit: "1",
    });

    await waitFor(() =>
      expect(screen.getAllByRole("link", { name: "Withdrawal" })).toHaveLength(2)
    );
    expect(screen.getAllByRole("link", { name: "Deposit" })).toHaveLength(2);
    expect(screen.getByText("1.999998 USDC")).toBeTruthy();
    await nextPage();
    await waitFor(() =>
      expect(operations).toHaveBeenLastCalledWith({
        ownerAddress: CUSTOMER_ADDRESS,
        includeLegacy: "true",
        cursor: "next",
        limit: 25,
      })
    );
    await waitFor(() => expect(tabRow.querySelector("time")).not.toBeNull());
    readAgain();
    await waitFor(() => expect(operations).toHaveBeenCalledTimes(3));
    expect(summaryReads()).toEqual([]);
  });

  it("names the wallet and lists its operations whatever its read returns", async () => {
    vi.spyOn(earnDashboardClient, "operations").mockResolvedValue({
      operations: [testEarnOperation({ status: "failed" })],
      nextCursor: null,
    });
    const read = Promise.withResolvers<EarnCustomer[]>();
    renderCustomer(() => read.promise);

    expect(await screen.findByText("deposit-1")).toBeTruthy();
    expect(await findCustomerAddress()).toBeTruthy();
    read.resolve([]);
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
    expect(await findCustomerAddress()).toBeTruthy();
    expect(screen.queryByText("Couldn’t load Earn")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add reference" })).toBeNull();
  });

  it("shows Activity outcomes beside legacy movements, one row per withdrawal", async () => {
    const [paid, cancelled, expired, unsigned] = customerOperations();
    cancelled.status = "cancelled";
    required(cancelled.result).settlementOutcome = "cancelled";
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
          mint: USDC,
          direction: "withdrawal",
          status: "finalized",
          settled: "3",
        },
      ],
      nextCursor: null,
    });
    renderCustomer(() => [exitedCustomer]);

    expect(await screen.findByText("Cancelled")).toBeTruthy();
    expect(screen.getByText("Withdrawn")).toBeTruthy();
    expect(screen.getByText("Expired")).toBeTruthy();
    expect(
      screen.getAllByText(/^((cancel-)?op_\d|legacy-withdrawal)$/).map((row) => row.textContent)
    ).toEqual([paid.id, "legacy-withdrawal", cancelled.id, expired.id]);
  });
});

describe("Customer reference", () => {
  const unassigned = testEarnCustomer({ history: exitedRecords });

  it.each([
    { role: "viewer", reference: null },
    { role: "admin", reference: "customer_12345" },
  ] as const)(
    "offers a $role no reference to add on a wallet whose reference is $reference",
    async (row) => {
      ambient.role = row.role;
      renderCustomer(() => [{ ...unassigned, reference: row.reference }]);

      expect(await screen.findByText("Veda · Closed")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Add reference" })).toBeNull();
    }
  );

  async function openReference() {
    renderCustomer(() => [unassigned]);
    fireEvent.click(await screen.findByRole("button", { name: "Add reference" }));
    return {
      input: screen.getByRole("textbox", { name: "Customer reference" }),
      submit: screen.getByRole("button", { name: "Save reference" }),
    };
  }

  it("validates and saves a permanent reference once, then reads the customers again", async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof dashboard.dashboardFetch>>>();
    const save = vi.spyOn(dashboard, "dashboardFetch").mockReturnValue(pending.promise);
    const { input, submit } = await openReference();
    expect(submit.hasAttribute("disabled")).toBe(true);
    fireEvent.change(input, { target: { value: "name@example.org" } });
    fireEvent.click(submit);
    expect(screen.getByRole("alert").textContent).toContain("1 to 128");
    expect(save).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "customer_2" } });
    fireEvent.click(submit);
    expect(save).toHaveBeenCalledExactlyOnceWith("/api/dashboard/markets/earn/customer-reference", {
      method: "PUT",
      body: { ownerAddress: CUSTOMER_ADDRESS, reference: "customer_2" },
    });
    const back = screen.getByRole("button", { name: "Back to customers" });
    expect(back.hasAttribute("disabled")).toBe(true);
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    expect(submit.getAttribute("aria-busy")).toBe("true");
    expect(input.hasAttribute("disabled")).toBe(true);
    fireEvent.click(submit);
    expect(save).toHaveBeenCalledOnce();

    const reads = customersReads().length;
    pending.resolve({ ok: true, status: 200, data: { data: { reference: "customer_2" } } });
    expect(await screen.findByText("Customer reference saved.")).toBeTruthy();
    expect(screen.getByText(/customer_2/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add reference" })).toBeNull();
    expect(back.hasAttribute("disabled")).toBe(false);
    await waitFor(() => expect(customersReads().length).toBeGreaterThan(reads));
  });

  it.each([
    ["CONFLICT", /already has a reference/],
    ["IDEMPOTENCY_KEY_IN_FLIGHT", /Could not save/],
  ] as const)("explains a concurrent reference claim for %s", async (code, expected) => {
    vi.spyOn(dashboard, "dashboardFetch").mockResolvedValue({
      ok: false,
      status: 409,
      code,
      error: "conflict",
      body: null,
    });
    const { input, submit } = await openReference();
    fireEvent.change(input, { target: { value: "customer_2" } });
    fireEvent.click(submit);

    expect(await screen.findByText(expected)).toBeTruthy();
    const retry = screen.getByRole("button", { name: "Save reference" });
    expect(retry.getAttribute("aria-busy")).not.toBe("true");
    expect(retry.hasAttribute("disabled")).toBe(false);
    expect(retry.getAttribute("aria-disabled")).not.toBe("true");
  });
});

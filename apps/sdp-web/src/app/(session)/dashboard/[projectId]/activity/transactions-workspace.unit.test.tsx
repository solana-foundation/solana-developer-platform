// @vitest-environment jsdom

import {
  UNIFIED_TRANSACTION_MODULES,
  type UnifiedTransaction,
  type UnifiedTransactionModule,
} from "@sdp/types/unified-transactions";
import { SOL_MINT } from "@sdp/types/well-known-tokens";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import useSWR, { type State, SWRConfig, unstable_serialize } from "swr";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import {
  dashboardDataResponse,
  sentDashboardRequests,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { resetDashboardNavigation } from "@/test/dashboard-navigation";
import { EnglishI18n } from "@/test/i18n";
import { stubMatchMedia } from "@/test/media-queries";
import { required } from "@/test/required";
import { FreshSWRCache } from "@/test/swr";
import { restoreWindowLocation, setWindowPathname } from "@/test/window-location";
import { enabledPaymentTransactionKinds } from "./transaction-modules";
import type { TransactionsPageResult } from "./transactions-page.data";
import type { TransactionFilters } from "./transactions-query";
import { TransactionsWorkspace } from "./transactions-workspace";

vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/lib/use-solana-cluster", () => ({ useSolanaCluster: () => "devnet" }));

// The real menu is a Radix dropdown; render its sections flat so a test can read the options (labels
// stay out of the text, so the chips are the only text match).
vi.mock("@sdp/ui/filter-menu", () => ({
  FilterMenu: ({ sections }: { sections: { id: string; content: ReactNode }[] }) => (
    <div>
      {sections.map((section) => (
        <div key={section.id} data-filter-section={section.id}>
          {section.content}
        </div>
      ))}
    </div>
  ),
  FilterMenuOptions: ({ options }: { options: { value: string; label: string }[] }) => (
    <>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          data-filter-option={option.value}
          aria-label={option.label}
        />
      ))}
    </>
  ),
}));

const TRANSACTIONS_PATH = "/dashboard/prj_test_sandbox/payments/transactions";

let fetchMock: Mock<typeof fetch>;

/** Renders the workspace on the transactions page, its URL carrying `query`. */
function renderWorkspace(
  filters: TransactionFilters,
  modules: readonly UnifiedTransactionModule[],
  query = "",
  initialResult: TransactionsPageResult = { transactions: [], nextCursor: null },
  lockedModule?: UnifiedTransactionModule
) {
  setWindowPathname(`${TRANSACTIONS_PATH}${query}`);
  return render(
    <FreshSWRCache>
      <EnglishI18n>
        <TransactionsWorkspace
          initialFilters={filters}
          initialResult={initialResult}
          lockedModule={lockedModule}
          issuedTokensByMint={{}}
          wallets={[{ id: "cwlt_1", label: "Treasury", publicKey: "Pub111" }]}
          counterparties={[{ id: "cpty_42", name: "Acme Treasury" }]}
          modules={modules}
          paymentKinds={enabledPaymentTransactionKinds({ ramps: true })}
        />
      </EnglishI18n>
    </FreshSWRCache>
  );
}

async function expectListReads(paths: string[]) {
  await waitFor(() =>
    expect(sentDashboardRequests(fetchMock).map((request) => request.path)).toEqual(paths)
  );
}

beforeEach(() => {
  resetDashboardNavigation();
  stubMatchMedia();
  fetchMock = stubDashboardFetch(() =>
    dashboardDataResponse(200, { transactions: [], nextCursor: null })
  );
});

afterEach(() => {
  cleanup();
  restoreWindowLocation();
  vi.unstubAllGlobals();
});

describe("TransactionsWorkspace", () => {
  it.each([undefined, "payments"] as const)(
    "keeps rows and pager focus during navigation within one scope (locked module %s)",
    async (lockedModule) => {
      const nextPage = Promise.withResolvers<Response>();
      const filtered = Promise.withResolvers<Response>();
      fetchMock = stubDashboardFetch(({ path }) =>
        path.includes("cursor=second") ? nextPage.promise : filtered.promise
      );
      renderWorkspace(
        { cursors: [], module: lockedModule },
        UNIFIED_TRANSACTION_MODULES,
        "",
        { transactions: [ROW], nextCursor: "second" },
        lockedModule
      );
      const next = screen.getByLabelText("Next page");
      next.focus();
      fireEvent.click(next);
      expect(document.activeElement).toBe(next);
      expect(screen.getAllByText("Treasury").length).toBeGreaterThan(0);
      nextPage.resolve(
        dashboardDataResponse(200, {
          transactions: [{ ...ROW, custodyWalletLabel: "Second" }],
          nextCursor: "third",
        })
      );
      await screen.findAllByText("Second");
      expect(document.activeElement).toBe(next);

      const search = screen.getByRole("searchbox", { name: "Search transactions" });
      fireEvent.change(search, { target: { value: "abc" } });
      fireEvent.keyDown(search, { key: "Enter" });
      expect(screen.getAllByText("Second").length).toBeGreaterThan(0);
      filtered.resolve(dashboardDataResponse(200, { transactions: [], nextCursor: null }));
      await screen.findByText("No transactions found");
    }
  );

  it("hides old rows through successive queries in a new scope until its own rows arrive", async () => {
    const customers = Promise.withResolvers<void>();
    fetchMock = stubDashboardFetch(async () => {
      await customers.promise;
      return dashboardDataResponse(200, { transactions: [], nextCursor: null });
    });
    renderWorkspace({ cursors: [] }, UNIFIED_TRANSACTION_MODULES, "", {
      transactions: [ROW],
      nextCursor: null,
    });
    fireEvent.click(screen.getByRole("radio", { name: "Customers" }));
    expect(screen.queryByText("Treasury")).toBeNull();
    const search = screen.getByRole("searchbox", { name: "Search transactions" });
    fireEvent.change(search, { target: { value: "abc" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(screen.queryByText("Treasury")).toBeNull();
    await expectListReads([
      "/api/dashboard/payments/transactions?limit=25&scope=customers",
      "/api/dashboard/payments/transactions?limit=25&scope=customers&search=abc",
    ]);
    customers.resolve();
    await screen.findByText("No transactions found");
  });

  it("changes owner before reading a new page and keeps the search", async () => {
    renderWorkspace(
      { cursor: "b", cursors: ["a"], search: "abc" },
      UNIFIED_TRANSACTION_MODULES,
      "?cursor=b&cursors=a&search=abc"
    );
    fireEvent.click(screen.getByRole("radio", { name: "Customers" }));
    expect(new URLSearchParams(window.location.search).get("scope")).toBe("customers");
    expect(window.location.search).not.toContain("cursor");
    await expectListReads([
      "/api/dashboard/payments/transactions?limit=25&scope=customers&search=abc",
    ]);
  });
  it("commits a search only once it has three characters, from the first page", async () => {
    renderWorkspace(
      { cursor: "b", cursors: ["a"] },
      UNIFIED_TRANSACTION_MODULES,
      "?cursor=b&cursors=a"
    );
    const search = screen.getByRole("searchbox", { name: "Search transactions" });

    fireEvent.change(search, { target: { value: "xf" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(window.location.search).toBe("?cursor=b&cursors=a");

    fireEvent.change(search, { target: { value: "xfr_" } });
    act(() => {
      fireEvent.keyDown(search, { key: "Enter" });
    });
    expect(window.location.search).toBe("?search=xfr_");
    await expectListReads([
      "/api/dashboard/payments/transactions?limit=25&scope=organization&search=xfr_",
    ]);
  });

  it("names an active contact filter and clears it from its chip", async () => {
    renderWorkspace(
      { counterpartyId: "cpty_42", cursors: [] },
      UNIFIED_TRANSACTION_MODULES,
      "?counterpartyId=cpty_42"
    );

    expect(screen.getByText("Acme Treasury")).toBeDefined();
    act(() => fireEvent.click(screen.getByLabelText("Clear Contact filter")));
    expect(window.location.search).toBe("");
    await expectListReads(["/api/dashboard/payments/transactions?limit=25&scope=organization"]);
  });

  it("clears the module and kind together from the type chip", async () => {
    renderWorkspace(
      { module: "earn", kind: "deposit", cursors: [] },
      UNIFIED_TRANSACTION_MODULES,
      "?module=earn&kind=deposit"
    );

    expect(screen.getByText("Earn deposit")).toBeDefined();
    act(() => fireEvent.click(screen.getByLabelText("Clear Type filter")));
    expect(window.location.search).toBe("");
    await expectListReads(["/api/dashboard/payments/transactions?limit=25&scope=organization"]);
  });

  it("offers only the modules the channel leaves on in the Type filter", () => {
    const { container } = renderWorkspace({ cursors: [] }, ["payments"]);

    const types = [
      ...container.querySelectorAll('[data-filter-section="type"] [data-filter-option]'),
    ].map((option) => required(option.getAttribute("data-filter-option")).split(":")[0]);
    expect(new Set(types)).toEqual(new Set(["payments"]));
  });
});

const ROW: UnifiedTransaction = {
  id: "xfr_cached",
  module: "payments",
  kind: "pay",
  moduleId: "xfr_cached",
  moduleStatus: "confirmed",
  status: "succeeded",
  organizationId: "org_test",
  projectId: "prj_test",
  custodyWalletId: "cwlt_1",
  custodyWalletLabel: "Treasury",
  token: SOL_MINT,
  amount: "12.5",
  counterpartyId: null,
  signature: "sig_cached",
  createdAt: "2026-09-15T10:00:00.000Z",
};

/** Renders the workspace over an SWR cache that already holds `cached` for the first page. */
function renderOverCache(cached: TransactionsPageResult, initialResult?: TransactionsPageResult) {
  setWindowPathname(TRANSACTIONS_PATH);
  const cache = new Map<string, State<unknown, unknown>>([
    [
      unstable_serialize(paymentsQueryKeys.transactions({ query: "limit=25&scope=organization" })),
      { data: cached },
    ],
  ]);
  return render(
    <SWRConfig value={{ provider: () => cache }}>
      <EnglishI18n>
        <TransactionsWorkspace
          initialFilters={{ cursors: [] }}
          initialResult={initialResult}
          issuedTokensByMint={{}}
          wallets={[]}
          counterparties={[]}
          modules={UNIFIED_TRANSACTION_MODULES}
          paymentKinds={enabledPaymentTransactionKinds({ ramps: true })}
        />
      </EnglishI18n>
    </SWRConfig>
  );
}

/** Home's Recent activity, reading the workspace's first-page key before it mounts. */
function EarlierView() {
  const { data } = useSWR(
    paymentsQueryKeys.transactions({ query: "limit=25&scope=organization" }),
    async (): Promise<TransactionsPageResult> => ({ transactions: [ROW], nextCursor: null })
  );
  return <p>{data === undefined ? "reading" : "read"}</p>;
}

describe("TransactionsWorkspace cached pages", () => {
  // Home's Recent activity reads the same key just before; within SWR's dedupe window a read on
  // mount would reuse that request, so the server's newer page must replace it.
  it("shows the server's page over one an earlier view just read", async () => {
    setWindowPathname(TRANSACTIONS_PATH);
    const cache = new Map<string, State<unknown, unknown>>();
    const tree = (children: ReactNode) => (
      <SWRConfig value={{ provider: () => cache }}>
        <EnglishI18n>{children}</EnglishI18n>
      </SWRConfig>
    );
    const view = render(tree(<EarlierView />));
    await screen.findByText("read");

    view.rerender(
      tree(
        <TransactionsWorkspace
          initialFilters={{ cursors: [] }}
          initialResult={{ transactions: [], nextCursor: null }}
          issuedTokensByMint={{}}
          wallets={[]}
          counterparties={[]}
          modules={UNIFIED_TRANSACTION_MODULES}
          paymentKinds={enabledPaymentTransactionKinds({ ramps: true })}
        />
      )
    );

    expect(await screen.findByText("No transactions found")).toBeDefined();
    expect(screen.queryByText("Treasury")).toBeNull();
    expect(sentDashboardRequests(fetchMock)).toEqual([]);
  });

  it("shows the server's first page again on the way back from page 2, even when its read fails", async () => {
    setWindowPathname(TRANSACTIONS_PATH);
    fetchMock = stubDashboardFetch(({ path }) =>
      path.includes("cursor=second")
        ? dashboardDataResponse(200, {
            transactions: [{ ...ROW, id: "xfr_second", custodyWalletLabel: "Second" }],
            nextCursor: "third",
          })
        : dashboardDataResponse(429, { error: { code: "RATE_LIMITED", message: "Slow down" } })
    );
    render(
      <FreshSWRCache>
        <EnglishI18n>
          <TransactionsWorkspace
            initialFilters={{ cursors: [] }}
            initialResult={{ transactions: [ROW], nextCursor: "second" }}
            issuedTokensByMint={{}}
            wallets={[]}
            counterparties={[]}
            modules={UNIFIED_TRANSACTION_MODULES}
            paymentKinds={enabledPaymentTransactionKinds({ ramps: true })}
          />
        </EnglishI18n>
      </FreshSWRCache>
    );

    fireEvent.click(screen.getByLabelText("Next page"));
    await screen.findAllByText("Second");
    fireEvent.click(screen.getByLabelText("Previous page"));

    await waitFor(() => expect(screen.queryAllByText("Second")).toEqual([]));
    expect(screen.getAllByText("Treasury").length).toBeGreaterThan(0);
  });

  it("keeps the loaded rows with a warning when a refresh fails", async () => {
    fetchMock = stubDashboardFetch(() =>
      dashboardDataResponse(429, { error: { code: "RATE_LIMITED", message: "Slow down" } })
    );
    renderOverCache({ transactions: [ROW], nextCursor: null });

    expect(
      await screen.findByText("Couldn’t refresh activity. It may be out of date.")
    ).toBeDefined();
    expect(screen.queryByText("Unable to load transactions")).toBeNull();
    expect(screen.getAllByText("Treasury").length).toBeGreaterThan(0);
  });
});

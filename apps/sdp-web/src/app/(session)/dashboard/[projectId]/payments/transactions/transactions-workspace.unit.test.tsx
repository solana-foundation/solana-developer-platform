// @vitest-environment jsdom

import {
  UNIFIED_TRANSACTION_MODULES,
  type UnifiedTransactionModule,
} from "@sdp/types/unified-transactions";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import {
  dashboardDataResponse,
  dashboardErrorResponse,
  sentDashboardRequests,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { resetDashboardNavigation } from "@/test/dashboard-navigation";
import { stubMatchMedia } from "@/test/media-queries";
import { refreshFailedLine } from "@/test/read-status";
import { required } from "@/test/required";
import { LEDGER_DVP_LEG, LEDGER_PAYMENT, renderTransactionsWorkspace } from "@/test/transactions";
import { restoreWindowLocation, setWindowPathname } from "@/test/window-location";
import { enabledPaymentTransactionKinds } from "./transaction-modules";
import type { TransactionsPageResult } from "./transactions-page.data";
import type { TransactionFilters } from "./transactions-query";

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

const LIST_PATH = "/api/dashboard/payments/transactions?limit=25";
const NEXT_PAGE_PATH = "/api/dashboard/payments/transactions?limit=25&cursor=cursor_2";

let fetchMock: Mock<typeof fetch>;
let answer: () => Response | Promise<Response>;

/** Renders the workspace on the transactions page, its URL carrying `query`, seeded with `page`. */
function renderWorkspace(
  filters: TransactionFilters,
  modules: readonly UnifiedTransactionModule[],
  query = "",
  page: TransactionsPageResult = { transactions: [], nextCursor: null }
) {
  setWindowPathname(`${TRANSACTIONS_PATH}${query}`);
  return renderTransactionsWorkspace(
    {
      initialFilters: filters,
      issuedTokensByMint: {},
      wallets: [{ id: "cwlt_1", label: "Treasury", publicKey: "Pub111" }],
      counterparties: [{ id: "cpty_42", name: "Acme Treasury" }],
      modules,
      paymentKinds: enabledPaymentTransactionKinds({ ramps: true }),
    },
    page
  );
}

function listReads(): string[] {
  return sentDashboardRequests(fetchMock).map((request) => request.path);
}

async function expectListReads(paths: string[]) {
  await waitFor(() => expect(listReads()).toEqual(paths));
}

function readAt(): HTMLTimeElement {
  return required(document.querySelector("time"));
}

beforeEach(() => {
  resetDashboardNavigation();
  stubMatchMedia();
  answer = () => dashboardDataResponse(200, { transactions: [], nextCursor: null });
  fetchMock = stubDashboardFetch(() => answer());
});

afterEach(() => {
  cleanup();
  restoreWindowLocation();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("TransactionsWorkspace", () => {
  it("commits a search only once it has three characters, from the first page", async () => {
    await renderWorkspace(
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
    await expectListReads(["/api/dashboard/payments/transactions?limit=25&search=xfr_"]);
  });

  it("names an active contact filter and clears it from its chip", async () => {
    await renderWorkspace(
      { counterpartyId: "cpty_42", cursors: [] },
      UNIFIED_TRANSACTION_MODULES,
      "?counterpartyId=cpty_42"
    );

    expect(screen.getByText("Acme Treasury")).toBeDefined();
    act(() => fireEvent.click(screen.getByLabelText("Clear Contact filter")));
    expect(window.location.search).toBe("");
    await expectListReads([LIST_PATH]);
  });

  it("clears the module and kind together from the type chip", async () => {
    await renderWorkspace(
      { module: "earn", kind: "deposit", cursors: [] },
      UNIFIED_TRANSACTION_MODULES,
      "?module=earn&kind=deposit"
    );

    expect(screen.getByText("Earn · Deposit")).toBeDefined();
    act(() => fireEvent.click(screen.getByLabelText("Clear Type filter")));
    expect(window.location.search).toBe("");
    await expectListReads([LIST_PATH]);
  });

  it("offers only the modules the channel leaves on in the Type filter", async () => {
    const { container } = await renderWorkspace({ cursors: [] }, ["payments"]);

    const types = [
      ...container.querySelectorAll('[data-filter-section="type"] [data-filter-option]'),
    ].map((option) => required(option.getAttribute("data-filter-option")).split(":")[0]);
    expect(new Set(types)).toEqual(new Set(["payments"]));
  });
});

describe("the list's read", () => {
  const FIRST_PAGE = { transactions: [LEDGER_PAYMENT], nextCursor: "cursor_2" };
  const LAST_PAGE = { transactions: [LEDGER_DVP_LEG], nextCursor: null };

  it("shows the server's page without asking again, and holds it and the pager while the next page loads", async () => {
    const nextPage = Promise.withResolvers<Response>();
    answer = () => nextPage.promise;
    await renderWorkspace({ cursors: [] }, UNIFIED_TRANSACTION_MODULES, "", FIRST_PAGE);
    expect(screen.getByText("Pay")).toBeDefined();
    expect(listReads()).toEqual([]);

    const busy = () =>
      required(screen.getByRole("table").closest("section")).getAttribute("aria-busy");
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    // A second press before the next page lands must not move past it.
    const next = screen.getByRole("button", { name: "Next page" });
    fireEvent.click(next);
    expect(next).toHaveProperty("disabled", true);
    expect(busy()).toBe("true");
    expect(window.location.search).toBe("?cursor=cursor_2&cursors=cursor_2");

    await act(async () => nextPage.resolve(dashboardDataResponse(200, LAST_PAGE)));
    expect(await screen.findByText("Fund leg")).toBeDefined();
    expect(screen.queryByText("Pay")).toBeNull();
    expect(busy()).toBe("false");
    expect(listReads()).toEqual([NEXT_PAGE_PATH]);
  });

  it("says the next page could not be loaded instead of showing the last page's rows", async () => {
    answer = () => dashboardErrorResponse(503, "Upstream timed out");
    await renderWorkspace({ cursors: [] }, UNIFIED_TRANSACTION_MODULES, "", FIRST_PAGE);

    fireEvent.click(screen.getByRole("button", { name: "Next page" }));

    expect(await screen.findByText("Unable to load transactions")).toBeDefined();
    expect(screen.queryByText("Pay")).toBeNull();
    expect(screen.getByRole("alert").querySelector("button")).not.toBeNull();
  });

  it("re-reads the list from its refresh control, and keeps the rows when a refresh fails", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-01T10:00:00.000Z"));
    await renderWorkspace({ cursors: [] }, UNIFIED_TRANSACTION_MODULES, "", FIRST_PAGE);
    expect(readAt().getAttribute("datetime")).toBe("2026-12-01T10:00:00.000Z");

    now.mockReturnValue(Date.parse("2026-12-01T10:05:00.000Z"));
    answer = () => dashboardDataResponse(200, LAST_PAGE);
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("Fund leg")).toBeDefined();
    expect(readAt().getAttribute("datetime")).toBe("2026-12-01T10:05:00.000Z");

    answer = () => dashboardErrorResponse(503, "Upstream timed out");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    const notice = await screen.findByText(refreshFailedLine());
    expect(notice.textContent).toBe(`Refresh failed. Last updated ${readAt().textContent}.`);
    expect(screen.getByText("Fund leg")).toBeDefined();
    expect(listReads()).toEqual([LIST_PATH, LIST_PATH]);
  });
});

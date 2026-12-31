// @vitest-environment jsdom

import type {
  CustomerTotals,
  EarnCorePositionSummary,
  EarnPositionsResponse,
} from "@sdp/types/earn-core";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardHeaderTabsTrailingContext } from "@/components/dashboard-header-tabs-context";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { EnglishI18n } from "@/test/i18n";
import { stubMatchMedia } from "@/test/media-queries";
import { stubResizeObserver } from "@/test/resize-observer";
import { FreshSWRCache } from "@/test/swr";
import * as earnData from "./earn-data";
import { EmbeddedYieldDashboard } from "./embedded-yield-dashboard";

vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/contexts/dashboard-workspace-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/dashboard-workspace-context")>()),
  useDashboardWorkspace: () => ({
    sdpEnvironment: "sandbox",
    dashboardAccess: { role: "member" },
  }),
}));

const USDC = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
const SOL = WELL_KNOWN_TOKENS.SOL.mints.devnet.address;
const CUSTOMER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const NONE = { actual: "0", quoted: "0" };
const NO_FEES = { wallet: NONE, partner: NONE, sponsored: NONE };
const NO_GAPS = {
  unknownAmountCount: 0,
  quotedFeeCount: 0,
  unknownFeeCount: 0,
  undatedFeeCount: 0,
};

function summary(tokenMints: readonly string[] = [USDC]): EarnCorePositionSummary {
  return {
    costBasisCoverage: "complete",
    unknownCostBasisPositionCount: 0,
    walletCount: 1,
    positionCount: tokenMints.length,
    unavailablePositionCount: 0,
    totalsByStrategy: tokenMints.map((tokenMint, index) => ({
      provider: "kamino",
      providerReference: `vault-${index}`,
      label: `Vault ${index}`,
      walletCount: 1,
      positionCount: 1,
      ownerAddresses: [CUSTOMER],
      totalsByToken: [],
      positions: [
        {
          id: `position-${index}`,
          ownerAddress: CUSTOMER,
          provider: "kamino",
          providerReference: `vault-${index}`,
          label: `Vault ${index}`,
          tokenMint,
          shareMint: "share-mint",
          createdAt: null,
          closedAt: null,
          tokenValue: "40",
        },
      ],
    })),
    totalsByToken: tokenMints.map((tokenMint) => ({
      tokenMint,
      walletCount: 1,
      positionCount: 1,
      unavailablePositionCount: 0,
      tokenValue: "40",
      costBasis: "40",
      earned: "0",
    })),
    customerHistory: {
      references: {},
      positions: tokenMints.map((tokenMint, index) => ({
        id: `position-${index}`,
        provider: "kamino",
        providerReference: `vault-${index}`,
        ownerAddress: CUSTOMER,
        tokenMint,
        label: `Vault ${index}`,
        deposits: "100",
        withdrawals: "60",
        earned: "0",
        pending: false,
        firstActivity: "2026-09-02T10:00:00.000Z",
        lastActivity: "2026-12-20T10:00:00.000Z",
      })),
    },
  };
}

/** What the tab reads: the summary, and no page of rows. */
function customers(summary: EarnCorePositionSummary): EarnPositionsResponse {
  return {
    positions: [],
    hasMore: false,
    nextCursor: null,
    coverage: "sdp_tracked_positions",
    summary,
  };
}

function totals(overrides: Partial<CustomerTotals> = {}): CustomerTotals {
  return {
    totalsByToken: [{ tokenMint: USDC, deposits: "1250.5", withdrawals: "0.000001" }],
    networkFees: NO_FEES,
    coverage: NO_GAPS,
    ...overrides,
  };
}

const read = vi.spyOn(earnDashboardClient, "customerTotals");
const positions = vi.spyOn(earnDashboardClient, "positions");
let tabRow: HTMLDivElement;

beforeEach(() => {
  // Only the clock: the reads and `waitFor` keep real timers.
  vi.useFakeTimers({ now: new Date("2026-12-22T12:00:00.000Z"), toFake: ["Date"] });
  window.history.replaceState(null, "", "/");
  stubMatchMedia();
  stubResizeObserver();
  tabRow = document.createElement("div");
  document.body.append(tabRow);
  vi.spyOn(earnData, "useEarnStrategies").mockReturnValue({
    strategies: [],
    isLoading: false,
    error: undefined,
    refresh: async () => {},
  });
  positions.mockResolvedValue(customers(summary()));
  read.mockResolvedValue(totals());
});

afterEach(() => {
  cleanup();
  tabRow.remove();
  read.mockReset();
  positions.mockReset();
  vi.useRealTimers();
});

function renderTab(search = "") {
  window.history.replaceState(null, "", `/${search}`);
  render(
    <FreshSWRCache>
      <EnglishI18n>
        <DashboardHeaderTabsTrailingContext.Provider value={tabRow}>
          <EmbeddedYieldDashboard integrationHref="/dashboard/markets/earn?tab=integration" />
        </DashboardHeaderTabsTrailingContext.Provider>
      </EnglishI18n>
    </FreshSWRCache>
  );
}

async function renderCustomers(search = "") {
  renderTab(search);
  await screen.findByRole("heading", { name: /Deposits, withdrawals and fees/ });
}

function row(label: string): string | null | undefined {
  return screen.getByText(label, { selector: "dt" }).nextElementSibling?.textContent;
}

/** The summary's figure, a current one that no period changes. */
function walletHoldings() {
  return screen.getByRole("heading", { name: "Wallet holdings" }).nextElementSibling?.textContent;
}

/** The Deposits row's amounts, one per line. */
function lines() {
  const amounts = screen.getByText("Deposits", { selector: "dt" }).nextElementSibling;
  return Array.from(amounts?.firstElementChild?.children ?? [], (line) => line.textContent);
}

function field(name: "From" | "To") {
  return screen.getByRole<HTMLInputElement>("textbox", { name });
}

function typeDay(name: "From" | "To", day: string) {
  fireEvent.change(field(name), { target: { value: day } });
  fireEvent.keyDown(field(name), { key: "Enter" });
}

function pick(preset: string) {
  fireEvent.click(screen.getByRole("radio", { name: preset }));
}

function note() {
  return screen.getByText(/Activity outside SDP isn’t included\./).textContent;
}

describe("Customers period totals", () => {
  it("opens on the last 30 UTC days and states each payer's fees", async () => {
    read.mockResolvedValue(
      totals({
        networkFees: {
          wallet: { actual: "0.000125", quoted: "0.00001" },
          partner: { actual: "0", quoted: "0.000005" },
          sponsored: NONE,
        },
      })
    );
    await renderCustomers();

    await waitFor(() => expect(row("Deposits")).toBe("$1,250.50"));
    expect(read).toHaveBeenCalledExactlyOnceWith({ from: "2026-11-23", to: undefined });
    expect(screen.getByRole("radio", { name: "Last 30 days" })).toHaveProperty("checked", true);
    expect(field("From").value).toBe("Nov 23, 2026");
    expect(field("To").value).toBe("Dec 22, 2026");
    expect(row("Withdrawals")).toBe("<$0.01");
    expect(row("Paid by customers")).toBe("0.000125 SOL + 0.00001 SOL quoted");
    // A payer with only quotes shows no actual amount, not a zero one.
    expect(row("Paid by your fee payer")).toBe("0.000005 SOL quoted");
    expect(row("Paid by SDP")).toBe("0.00 SOL");
  });

  it("keeps the picked period in the URL and leaves the positions alone", async () => {
    await renderCustomers("?tab=embedded-yield");
    pick("Last 90 days");
    expect(window.location.search).toBe("?tab=embedded-yield&from=90d");
    await waitFor(() =>
      expect(read).toHaveBeenLastCalledWith({ from: "2026-09-24", to: undefined })
    );
    pick("All time");
    expect(window.location.search).toBe("?tab=embedded-yield&from=all");
    expect([field("From").value, field("To").value]).toEqual(["", ""]);
    await waitFor(() => expect(read).toHaveBeenLastCalledWith({ from: undefined, to: undefined }));
    pick("Last 30 days");
    expect(window.location.search).toBe("?tab=embedded-yield");
    expect(positions).toHaveBeenCalledOnce();
  });

  it("takes the days the viewer types and never sends a backwards range", async () => {
    await renderCustomers();
    typeDay("From", "2026-12-01");
    expect(window.location.search).toBe("?from=2026-12-01&to=2026-12-22");
    for (const preset of screen.getAllByRole("radio", { name: /days|All time/ })) {
      expect(preset).toHaveProperty("checked", false);
    }
    typeDay("To", "2026-11-15");
    expect(window.location.search).toBe("?from=2026-11-15&to=2026-11-15");
    await waitFor(() =>
      expect(read).toHaveBeenLastCalledWith({ from: "2026-11-15", to: "2026-11-15" })
    );
    typeDay("From", "");
    expect(window.location.search).toBe("?to=2026-11-15");
    typeDay("To", "");
    expect(window.location.search).toBe("?from=all");
    expect(screen.getByRole("radio", { name: "All time" })).toHaveProperty("checked", true);
  });

  it("opens on the days a link names", async () => {
    await renderCustomers("?from=2026-10-01&to=2026-10-31");
    expect(field("From").value).toBe("Oct 1, 2026");
    expect(field("To").value).toBe("Oct 31, 2026");
    await waitFor(() =>
      expect(read).toHaveBeenCalledExactlyOnceWith({ from: "2026-10-01", to: "2026-10-31" })
    );
  });

  it("shows no figure of the last period while the next one loads", async () => {
    await renderCustomers();
    await waitFor(() => expect(row("Deposits")).toBe("$1,250.50"));
    const next = Promise.withResolvers<CustomerTotals>();
    read.mockReturnValue(next.promise);
    pick("All time");
    expect(row("Deposits")).toBe("");
    expect(row("Paid by SDP")).toBe("");
    // The holdings above keep their figures.
    expect(walletHoldings()).toBe("$40.00");
    next.resolve(
      totals({ totalsByToken: [{ tokenMint: USDC, deposits: "9000", withdrawals: "0" }] })
    );
    await waitFor(() => expect(row("Deposits")).toBe("$9,000.00"));
  });

  it("keeps each deposit token on its own line, before and after the read", async () => {
    positions.mockResolvedValue(customers(summary([USDC, SOL])));
    const first = Promise.withResolvers<CustomerTotals>();
    read.mockReturnValue(first.promise);
    await renderCustomers();
    expect(lines()).toEqual(["", ""]);
    first.resolve(
      totals({
        totalsByToken: [
          { tokenMint: SOL, deposits: "2", withdrawals: "0" },
          { tokenMint: USDC, deposits: "5", withdrawals: "0" },
        ],
      })
    );
    await waitFor(() => expect(lines()).toEqual(["$5.00", "2.00 SOL"]));
  });

  it("keeps the failure visible until the retry succeeds", async () => {
    read.mockRejectedValue(new Error("unavailable"));
    await renderCustomers();
    expect(await screen.findByText("Couldn’t load these totals.")).toBeTruthy();
    expect(row("Deposits")).toBe("—");
    expect(row("Paid by customers")).toBe("—");
    expect(walletHoldings()).toBe("$40.00");
    const retry = Promise.withResolvers<CustomerTotals>();
    read.mockReturnValue(retry.promise);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: /^Try again/ }).getAttribute("aria-busy")).toBe(
      "true"
    );
    expect(screen.getByText("Couldn’t load these totals.")).toBeTruthy();
    expect(row("Deposits")).toBe("—");
    retry.resolve(totals());
    await waitFor(() => expect(row("Deposits")).toBe("$1,250.50"));
    expect(screen.queryByText("Couldn’t load these totals.")).toBeNull();
  });

  it("re-reads the period from the tab's refresh and says when that failed", async () => {
    await renderCustomers();
    await waitFor(() => expect(row("Deposits")).toBe("$1,250.50"));
    read.mockRejectedValue(new Error("unavailable"));
    fireEvent.click(within(tabRow).getByRole("button", { name: "Read customer positions again" }));
    expect(
      await screen.findByText(/Couldn’t refresh these totals\. They may be out of date\./)
    ).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(2);
    expect(row("Deposits")).toBe("$1,250.50");
  });

  it("explains how a fee can still count with no tracked settlements", async () => {
    read.mockResolvedValue(
      totals({
        totalsByToken: [{ tokenMint: USDC, deposits: "0.000000", withdrawals: "0" }],
        networkFees: { ...NO_FEES, wallet: { actual: "0.000006", quoted: "0" } },
      })
    );
    await renderCustomers();
    await waitFor(() =>
      expect(note()).toContain(
        "No deposits or withdrawals settled for tracked positions in this period."
      )
    );
    expect(
      screen.getByRole("button", { name: /withdrawals from untracked positions/ })
    ).toBeTruthy();
    expect(row("Deposits")).toBe("$0.00");
    expect(row("Withdrawals")).toBe("$0.00");
    expect(row("Paid by customers")).toBe("0.000006 SOL");
  });

  it.each([
    [
      { quotedFeeCount: 1, unknownFeeCount: 1, undatedFeeCount: 1, unknownAmountCount: 1 },
      "1 transaction has only a quoted fee. 1 network fee is unknown and left out. 1 fee has no date yet, so it counts only in All time. 1 settled amount is unknown and left out. Activity outside SDP isn’t included.",
    ],
    [
      { quotedFeeCount: 1200, unknownFeeCount: 3, undatedFeeCount: 2, unknownAmountCount: 4 },
      "1,200 transactions have only a quoted fee. 3 network fees are unknown and left out. 2 fees have no date yet, so they count only in All time. 4 settled amounts are unknown and left out. Activity outside SDP isn’t included.",
    ],
  ])("counts what the totals leave out: %o", async (coverage, sentence) => {
    read.mockResolvedValue(
      totals({ coverage, totalsByToken: [{ tokenMint: USDC, deposits: "0", withdrawals: "0" }] })
    );
    await renderCustomers();
    await waitFor(() => expect(note()).toBe(sentence));
  });

  it("counts every customer wallet whatever the wallet filter shows", async () => {
    await renderCustomers();
    await waitFor(() => expect(row("Deposits")).toBe("$1,250.50"));
    pick("Closed");
    expect(screen.getByText("No wallets in this view")).toBeTruthy();
    expect(row("Deposits")).toBe("$1,250.50");
    for (const [query] of read.mock.calls) {
      expect(query).toEqual({ from: "2026-11-23", to: undefined });
    }
  });

  it("holds a zero for customers who only deposited outside SDP", async () => {
    const outside = summary();
    const [holding] = outside.customerHistory?.positions ?? [];
    if (!holding) throw new Error("expected a holding");
    outside.customerHistory = {
      references: {},
      positions: [{ ...holding, tracked: false, deposits: null, withdrawals: null, earned: null }],
    };
    positions.mockResolvedValue(customers(outside));
    const first = Promise.withResolvers<CustomerTotals>();
    read.mockReturnValue(first.promise);
    await renderCustomers();
    expect(lines()).toEqual([""]);
    first.resolve(totals({ totalsByToken: [] }));
    await waitFor(() => expect(lines()).toEqual(["$0.00"]));
    expect(note()).toBe(
      "No deposits or withdrawals settled for tracked positions in this period. Activity outside SDP isn’t included."
    );
  });

  describe.each([
    ["", "No customer positions in Sandbox"],
    ["?customers=closed", "No wallets in this view"],
  ])("while the project has no customer (%s)", (search, message) => {
    beforeEach(() => {
      positions.mockResolvedValue(customers({ ...summary([]), walletCount: 0 }));
    });

    it("stays hidden after a failed refresh if nothing was ever charged", async () => {
      read.mockResolvedValue(totals({ totalsByToken: [] }));
      renderTab(search);
      expect(await screen.findByText(message)).toBeTruthy();
      await waitFor(() => expect(read).toHaveBeenCalledExactlyOnceWith({}));
      await act(async () => {});
      expect(screen.queryByText("Deposits, withdrawals and fees")).toBeNull();
      read.mockRejectedValue(new Error("unavailable"));
      await act(async () => {
        fireEvent.click(
          within(tabRow).getByRole("button", { name: "Read customer positions again" })
        );
      });
      expect(read).toHaveBeenCalledTimes(2);
      expect(screen.queryByText("Deposits, withdrawals and fees")).toBeNull();
    });

    it("shows what a failed first deposit paid, in any period", async () => {
      const partner = { actual: "0.000005", quoted: "0" };
      // Charged before the last 30 days.
      read.mockImplementation(async ({ from }) =>
        totals({ totalsByToken: [], networkFees: from ? NO_FEES : { ...NO_FEES, partner } })
      );
      await renderCustomers(search);
      expect(screen.getByText(message)).toBeTruthy();
      await waitFor(() => expect(row("Paid by your fee payer")).toBe("0.00 SOL"));
      expect(row("Deposits")).toBe("$0.00");
      pick("All time");
      await waitFor(() => expect(row("Paid by your fee payer")).toBe("0.000005 SOL"));
    });

    it.each(["quotedFeeCount", "unknownFeeCount"])(
      "shows a charge it knows only as a %s",
      async (gap) => {
        read.mockResolvedValue(totals({ totalsByToken: [], coverage: { ...NO_GAPS, [gap]: 1 } }));
        await renderCustomers(search);
        expect(row("Deposits")).toBe("$0.00");
        expect(row("Withdrawals")).toBe("$0.00");
        expect(note()).toContain(
          gap === "quotedFeeCount"
            ? "1 transaction has only a quoted fee."
            : "1 network fee is unknown and left out."
        );
      }
    );

    it("says so when the totals could not be read", async () => {
      read.mockRejectedValue(new Error("unavailable"));
      await renderCustomers(search);
      expect(await screen.findByText("Couldn’t load these totals.")).toBeTruthy();
    });
  });
});

// @vitest-environment jsdom

import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import type { UnifiedTransaction } from "@sdp/types/unified-transactions";
import { SOL_MINT, wellKnownMint } from "@sdp/types/well-known-tokens";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { type State, SWRConfig, unstable_serialize } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import * as earnReceiptTokens from "@/lib/earn-receipt-tokens";
import { dashboardRouter, resetDashboardNavigation } from "@/test/dashboard-navigation";
import type { TransactionsPageResult } from "./activity/transactions-page.data";
import type { PaymentsIssuedTokenSymbol } from "./payments/payments-page.data";
import { paymentsQueryKeys } from "./payments/payments-query-key";

const ISSUED_MINT = "Iss1edMintAddress1111111111111111111111111";
// A sandbox project runs on devnet, where this is the well-known USDC.
const USDC_MINT = wellKnownMint("USDC", "devnet") ?? "";
const TRANSACTIONS_PATH = "/dashboard/prj_test_sandbox/activity";
/** The cache entry Recent activity reads, as the Transactions page would for the same query. */
const RECENT_TRANSACTIONS_KEY = unstable_serialize(
  paymentsQueryKeys.transactions({ query: "limit=10" })
);

const mocks = vi.hoisted(() => {
  const swr: Record<string, State<unknown, unknown>> = {};
  return {
    workspace: {
      sdpEnvironment: "sandbox",
      dashboardCacheScope: { userId: "user_h", orgId: "org_h" },
      selectedProjectId: "prj_test_sandbox",
      initialQuickStartStatus: { hasWallet: false, apiKeyCount: 0, lastCallAt: null },
      flags: { custody: true, issuance: true, payments: true },
      dashboardAccess: {
        capabilities: {
          canWrite: true,
          canManageCustody: true,
          canManageTokenWrite: true,
          canManageApiKeys: true,
        },
      },
    },
    swr,
  };
});

vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useDashboardWorkspace: () => mocks.workspace,
  useOptionalDashboardWorkspace: () => mocks.workspace,
  useCanWrite: () => mocks.workspace.dashboardAccess.capabilities.canWrite,
}));

const { HomeWorkspace } = await import("./home-workspace");

const PAYMENT: UnifiedTransaction = {
  id: "xfr_pay",
  module: "payments",
  kind: "pay",
  moduleId: "xfr_pay",
  moduleStatus: "confirmed",
  status: "succeeded",
  organizationId: "org_h",
  projectId: "prj_test_sandbox",
  custodyWalletId: "cwlt_test",
  custodyWalletLabel: "Treasury",
  token: USDC_MINT,
  amount: "12.5",
  counterpartyId: "cpty_acme",
  signature: "sig_pay",
  createdAt: "2026-09-25T11:30:00.000Z",
};

const DVP_LEG: UnifiedTransaction = {
  id: "dvp_trade:fund:a",
  module: "dvp",
  kind: "fund",
  moduleId: "dvp_trade",
  moduleStatus: "funded",
  status: "pending",
  organizationId: "org_h",
  projectId: "prj_test_sandbox",
  custodyWalletId: null,
  custodyWalletLabel: null,
  token: null,
  amount: null,
  counterpartyId: null,
  signature: null,
  createdAt: "2026-09-25T11:00:00.000Z",
};

/** Seeds the ledger read Recent activity makes. */
function seedTransactions(state: State<TransactionsPageResult, unknown>) {
  mocks.swr[RECENT_TRANSACTIONS_KEY] = state;
}

const BALANCES: CustodyWalletTokenBalance[] = [
  {
    token: "USDC",
    mint: USDC_MINT,
    amount: "250000000",
    uiAmount: "250",
    decimals: 6,
    usdValue: 250,
  },
  {
    token: "ACME",
    mint: ISSUED_MINT,
    amount: "1000",
    uiAmount: "1000",
    decimals: 0,
    usdValue: 0,
  },
];
const ISSUED: PaymentsIssuedTokenSymbol[] = [
  { id: "tok_acme", mintAddress: ISSUED_MINT, symbol: "ACME", imageUrl: null },
];
// SAFETY: the Overview reads a wallet only to count it, so a bare id stands in for the summary.
const WALLET = { id: "w_1" } as unknown as PaymentsDashboardWallet;

function renderOverview(
  props: Partial<{
    totalBalance: number | null;
    totalBalanceError: string | null;
    wallets: PaymentsDashboardWallet[];
    balances: CustodyWalletTokenBalance[];
    walletCount: number;
    counterparties: { id: string; name: string }[];
  }> = {}
) {
  const cache = new Map(Object.entries(mocks.swr));
  const cacheReads = vi.spyOn(cache, "get");
  const view = render(
    <SWRConfig value={{ provider: () => cache, isPaused: () => true }}>
      <I18nProvider locale="en" messages={getMessages("en")}>
        <HomeWorkspace
          totalBalance={props.totalBalance === undefined ? 250 : props.totalBalance}
          totalBalanceError={props.totalBalanceError ?? null}
          wallets={props.wallets ?? [WALLET]}
          balances={props.balances ?? BALANCES}
          walletCount={props.walletCount ?? 2}
          issuedTokens={ISSUED}
          counterparties={props.counterparties}
          balancesReadAtMs={null}
        />
      </I18nProvider>
    </SWRConfig>
  );
  return { ...view, swrReadKeys: () => cacheReads.mock.calls.map(([key]) => key) };
}

const section = (name: string) =>
  document.querySelector<HTMLElement>(`[data-overview-section="${name}"]`);

/** A section the test expects on the page. */
function requireSection(name: string): HTMLElement {
  const found = section(name);
  if (!found) throw new Error(`No ${name} section`);
  return found;
}

/** The element at an index of a list the test has already counted. */
function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`No item at ${index}`);
  return item;
}

beforeEach(() => {
  resetDashboardNavigation();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-25T12:00:00.000Z"));
  mocks.workspace.flags = { custody: true, issuance: true, payments: true };
  mocks.workspace.dashboardAccess.capabilities = {
    canWrite: true,
    canManageCustody: true,
    canManageTokenWrite: true,
    canManageApiKeys: true,
  };
  mocks.swr = {
    "dashboard-home-volume": {
      data: volumeSummary({ [USDC_MINT]: "1234.5" }, 3),
    },
    [RECENT_TRANSACTIONS_KEY]: { data: { transactions: [], nextCursor: null } },
  };
});

/** The ledger's summary of today, as `GET /v1/transactions/summary` answers it. */
function volumeSummary(totals: Record<string, string>, transactionCount: number) {
  return {
    totals: Object.entries(totals).map(([token, amount]) => ({
      token,
      amount,
      transactionCount: 1,
    })),
    transactionCount,
    withoutAmountCount: 0,
    depositSync: { status: "current", syncedAt: "2026-09-25T11:59:00.000Z" },
  };
}

/** One SOL held with no price, as when the API has no price feed for it. */
const UNPRICED_SOL: CustodyWalletTokenBalance = {
  token: "SOL",
  mint: SOL_MINT,
  amount: "1000000000",
  uiAmount: "1",
  decimals: 9,
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Overview (HomeWorkspace)", () => {
  it("leads a populated organization with its balance, holdings, census and every action", () => {
    const { swrReadKeys } = renderOverview();

    const scoped = within(requireSection("balance"));
    expect(scoped.getByText("Total balance")).toBeTruthy();
    // The total and the USDC row it is made of.
    expect(scoped.getAllByText("$250.00")).toHaveLength(2);
    expect(scoped.getByText("SDP-Minted")).toBeTruthy();
    const wallets = scoped.getByRole("link", { name: "2 wallets" });
    expect(wallets.getAttribute("href")).toBe("/dashboard/prj_test_sandbox/wallets");
    const tokens = scoped.getByRole("link", { name: "2 tokens" });
    expect(scoped.getByRole("link", { name: "View all holdings" }).getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/tokens"
    );
    const volume = scoped.getByRole("link", { name: "$1,234.50 today’s volume" });
    // Wallets and tokens share a line and today's volume holds its own, so the volume figure
    // landing after the counts never rewraps them.
    expect(tokens.parentElement).toBe(wallets.parentElement);
    expect(wallets.parentElement?.contains(volume)).toBe(false);

    const actions = within(requireSection("actions"));
    expect(actions.getByText("Create a wallet")).toBeTruthy();
    expect(actions.getByText("Create a draft token")).toBeTruthy();
    expect(actions.getByText("Send a payment")).toBeTruthy();
    expect(actions.getByText("Issue an API key")).toBeTruthy();

    expect(section("quick-start")).toBeTruthy();
    expect(screen.getByText("No recent activity found yet.")).toBeTruthy();
    expect(swrReadKeys()).toContain("dashboard-home-volume");
    expect(swrReadKeys()).toContain(RECENT_TRANSACTIONS_KEY);
  });

  it("reads one wallet and one token in the singular and a dash while volume is unknown", () => {
    // The summary failed: a dash, never a measured $0.00.
    mocks.swr["dashboard-home-volume"] = { error: new Error() };
    renderOverview({ walletCount: 1, balances: [at(BALANCES, 0)] });
    const balance = within(requireSection("balance"));
    expect(balance.getByText("wallet")).toBeTruthy();
    expect(balance.getByText("token")).toBeTruthy();
    expect(balance.getByText("—")).toBeTruthy();
  });

  it("reports an unavailable balance instead of a false zero", () => {
    renderOverview({ totalBalance: null, totalBalanceError: "Balances are down." });
    const balance = within(requireSection("balance"));
    expect(balance.getByText("Unavailable")).toBeTruthy();
    expect(balance.getByText("Balances are down.")).toBeTruthy();
  });

  it("names holdings with no price feed rather than totalling them", () => {
    renderOverview({ totalBalance: null });
    expect(screen.getByText("Holdings with no price feed")).toBeTruthy();
  });

  it("lists a holding with no price beside the count, and says the total leaves it out", () => {
    renderOverview({ balances: [at(BALANCES, 0), UNPRICED_SOL] });
    const balance = within(requireSection("balance"));
    expect(balance.getByRole("link", { name: "2 tokens" })).toBeTruthy();
    expect(balance.getByText("SOL")).toBeTruthy();
    expect(
      balance.getByRole("button", { name: "Excludes 1 token with no price feed." })
    ).toBeTruthy();
  });

  it("names an Earn receipt token in the balance list by its strategy, whole", () => {
    const receiptMint = "Rcpt1TokenMint11111111111111111111111111111";
    vi.spyOn(earnReceiptTokens, "useEarnReceiptTokens").mockReturnValue(
      new Map([[receiptMint, "Kamino Prime USDC Vault"]])
    );
    renderOverview({
      balances: [
        at(BALANCES, 0),
        { token: "kUSDC", mint: receiptMint, amount: "5000000", uiAmount: "5", decimals: 6 },
      ],
    });
    const balance = within(requireSection("balance"));
    expect(balance.getByText("Kamino Prime USDC Vault")).toBeTruthy();
    expect(balance.queryByText("kUSDC")).toBeNull();
  });

  it("counts an Earn deposit in the total at its deposit-token value", () => {
    const receiptMint = "Rcpt1TokenMint11111111111111111111111111111";
    const holdings = new Map([
      [
        receiptMint,
        {
          label: "RockawayX RWA USDC",
          tokenMint: USDC_MINT,
          shares: "4.771955",
          tokenValue: "5.02",
        },
      ],
    ]);
    vi.spyOn(earnReceiptTokens, "useProjectValuedBalances").mockImplementation((balances) => ({
      balances: earnReceiptTokens.withReceiptHoldingValues(balances, holdings),
      valuing: false,
    }));
    renderOverview({
      totalBalance: 194.86,
      balances: [
        {
          token: "USDC",
          mint: USDC_MINT,
          amount: "194884508",
          uiAmount: "194.884508",
          decimals: 6,
          usdPrice: 0.99988,
          usdValue: 194.86,
        },
        { token: "ROC", mint: receiptMint, amount: "4771955", uiAmount: "4.771955", decimals: 6 },
      ],
    });
    const balance = within(requireSection("balance"));
    // 194.86 + 5.02 × 0.99988, the USDC quote from the same read.
    expect(balance.getByText("$199.88")).toBeTruthy();
    expect(balance.getByText("$5.02")).toBeTruthy();
    expect(balance.queryByRole("button", { name: /no price feed/ })).toBeNull();
  });

  it("holds the total and its rows while Earn positions are valued", () => {
    vi.spyOn(earnReceiptTokens, "useProjectValuedBalances").mockImplementation((balances) => ({
      balances: [...balances],
      valuing: true,
    }));
    renderOverview({
      totalBalance: 194.86,
      balances: [
        {
          token: "USDC",
          mint: USDC_MINT,
          amount: "194884508",
          uiAmount: "194.884508",
          decimals: 6,
          usdPrice: 0.99988,
          usdValue: 194.86,
        },
      ],
    });
    const balance = within(requireSection("balance"));
    // Neither the short total nor a row shows before the positions land.
    expect(balance.queryByText("$194.86")).toBeNull();
    expect(balance.queryByText("USDC")).toBeNull();
    expect(balance.getByText("Loading…")).toBeTruthy();
  });

  it("holds the total, not the unpriced note, while receipt tokens alone are valued", () => {
    vi.spyOn(earnReceiptTokens, "useProjectValuedBalances").mockImplementation((balances) => ({
      balances: [...balances],
      valuing: true,
    }));
    renderOverview({ totalBalance: null, balances: [UNPRICED_SOL] });
    const balance = within(requireSection("balance"));
    expect(balance.queryByText("Holdings with no price feed")).toBeNull();
    expect(balance.getByText("Loading…")).toBeTruthy();
  });

  it("counts today's payments when one moved a token with no price, never adding SOL to dollars", () => {
    mocks.swr["dashboard-home-volume"] = {
      data: volumeSummary({ [SOL_MINT]: "0.5", [USDC_MINT]: "10" }, 2),
    };
    renderOverview({ balances: [at(BALANCES, 0), UNPRICED_SOL] });
    const balance = within(requireSection("balance"));
    expect(balance.getByRole("link", { name: "2 payments today" })).toBeTruthy();
  });

  it("labels today's volume as updating while deposits are still being read", () => {
    mocks.swr["dashboard-home-volume"] = {
      data: {
        ...volumeSummary({ [USDC_MINT]: "20" }, 20),
        depositSync: { status: "updating", syncedAt: null },
      },
    };
    renderOverview();
    const balance = within(requireSection("balance"));
    expect(balance.getByRole("link", { name: "$20.00 today’s volume, updating" })).toBeTruthy();
  });

  it("turns the first run into the wallet prompt with no activity list", () => {
    const { swrReadKeys } = renderOverview({
      wallets: [],
      balances: [],
      walletCount: 0,
      totalBalance: null,
    });
    expect(screen.getByRole("heading", { name: "Start with a wallet" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Create a wallet" }).getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/wallets/setup"
    );
    expect(section("activity")).toBeNull();
    // Neither the list nor the volume is on screen, so their read is never made.
    expect(swrReadKeys()).not.toContain("dashboard-home-volume");
    expect(swrReadKeys()).not.toContain(RECENT_TRANSACTIONS_KEY);
    const actions = within(requireSection("actions"));
    expect(actions.queryByText("Create a wallet")).toBeNull();
    expect(actions.queryByText("Send a payment")).toBeNull();
  });

  // Stable runs no Issuance, and its first run told a new organization about tokens it issues.
  it("names the token in the first-run prompt only where Issuance runs", () => {
    mocks.workspace.flags.issuance = false;
    renderOverview({ wallets: [], balances: [], walletCount: 0, totalBalance: null });
    expect(
      screen.getByText("Everything else here needs one: a payment has to leave from somewhere.")
    ).toBeTruthy();
    expect(screen.queryByText(/token you issue/)).toBeNull();
  });

  it("offers nothing a viewer cannot do", () => {
    mocks.workspace.flags = { custody: false, issuance: false, payments: false };
    mocks.workspace.dashboardAccess.capabilities = {
      canWrite: false,
      canManageCustody: false,
      canManageTokenWrite: false,
      canManageApiKeys: false,
    };
    renderOverview({ wallets: [], balances: [], walletCount: 0, totalBalance: null });
    expect(screen.queryByRole("link", { name: "Create a wallet" })).toBeNull();
    expect(
      screen.getByText(
        "You have read-only access. Ask a teammate who can make changes to add the first one."
      )
    ).toBeTruthy();
    expect(section("actions")).toBeNull();
  });

  it("offers a read-only member no payment to send, with payments on", () => {
    // A viewer's capabilities: every module flag on, but nothing beyond reads.
    mocks.workspace.dashboardAccess.capabilities = {
      canWrite: false,
      canManageCustody: false,
      canManageTokenWrite: false,
      canManageApiKeys: false,
    };
    renderOverview();
    expect(screen.queryByText("Send a payment")).toBeNull();
    expect(section("actions")).toBeNull();
    expect(screen.getByRole("link", { name: "View all activity" })).toBeTruthy();
  });

  it("lists the ledger's newest rows with status, kind, amount and contact", () => {
    seedTransactions({ data: { transactions: [PAYMENT, DVP_LEG], nextCursor: "cursor_2" } });
    renderOverview({ counterparties: [{ id: "cpty_acme", name: "Acme Treasury" }] });

    const activity = within(requireSection("activity"));
    const rows = activity.getAllByRole("link").filter((element) => element.tagName === "TR");
    expect(rows).toHaveLength(2);
    const [status, kind, amount, contact, wallet] = within(at(rows, 0))
      .getAllByRole("cell")
      .map((cell) => cell.textContent);
    expect(status).toBe("Confirmed");
    expect(kind).toContain("Pay");
    expect(amount).toBe("12.50 USDC");
    expect(contact).toBe("Acme Treasury");
    expect(wallet).toBe("Treasury");
    const other = within(at(rows, 1))
      .getAllByRole("cell")
      .map((cell) => cell.textContent);
    expect(other[0]).toBe("Pending");
    expect(other[1]).toContain("Fund leg");
    expect(other[2]).toBe("—");
    expect(other[3]).toBe("—");
    // Settled rows say nothing about updating.
    expect(activity.queryByText("Updating activity")).toBeNull();
  });

  it("opens each row's transaction page, by click or Enter", () => {
    seedTransactions({ data: { transactions: [PAYMENT, DVP_LEG], nextCursor: null } });
    renderOverview();

    const rows = within(requireSection("activity"))
      .getAllByRole("link")
      .filter((element) => element.tagName === "TR");
    fireEvent.click(at(rows, 0));
    expect(dashboardRouter.push).toHaveBeenLastCalledWith(`${TRANSACTIONS_PATH}/xfr_pay`);
    fireEvent.keyDown(at(rows, 1), { key: "Enter" });
    expect(dashboardRouter.push).toHaveBeenLastCalledWith(
      `${TRANSACTIONS_PATH}/dvp_trade%3Afund%3Aa`
    );
  });

  it("links View all activity to the Activity page", () => {
    renderOverview();
    const seeAll = within(requireSection("activity")).getByRole("link", {
      name: "View all activity",
    });
    expect(seeAll.getAttribute("href")).toBe(TRANSACTIONS_PATH);
  });

  it("says activity is updating while SDP records deposits, above the rows", () => {
    seedTransactions({
      data: {
        transactions: [PAYMENT],
        nextCursor: null,
        depositSync: { status: "updating", syncedAt: null },
      },
    });
    renderOverview();
    const activity = within(requireSection("activity"));
    expect(activity.getByRole("status").textContent).toBe("Updating activity");
    expect(activity.getByRole("link", { name: /Pay/ }).tagName).toBe("TR");
  });

  it("never calls the list empty while deposits are still updating", () => {
    seedTransactions({
      data: {
        transactions: [],
        nextCursor: null,
        depositSync: { status: "updating", syncedAt: "2026-09-25T11:59:00.000Z" },
      },
    });
    renderOverview();
    const activity = within(requireSection("activity"));
    expect(activity.getByRole("status").textContent).toBe("Updating activity");
    expect(activity.queryByText("No recent activity found yet.")).toBeNull();
    expect(activity.queryByRole("table")).toBeNull();
  });

  it("shows the empty message once deposits are current", () => {
    seedTransactions({
      data: {
        transactions: [],
        nextCursor: null,
        depositSync: { status: "current", syncedAt: "2026-09-25T11:59:00.000Z" },
      },
    });
    renderOverview();
    const activity = within(requireSection("activity"));
    expect(activity.getByText("No recent activity found yet.")).toBeTruthy();
    expect(activity.queryByText("Updating activity")).toBeNull();
  });

  it("shows a loading line before the first read, and the error once a read fails", () => {
    seedTransactions({});
    const { unmount } = renderOverview();
    expect(screen.getByText("Loading recent activity...")).toBeTruthy();
    unmount();

    seedTransactions({ error: new Error("Ledger is down.") });
    const second = renderOverview();
    expect(screen.getByText("Ledger is down.")).toBeTruthy();
    second.unmount();

    seedTransactions({ error: new Error("") });
    renderOverview();
    expect(screen.getByText("Activity is unavailable right now.")).toBeTruthy();
  });

  it("marks an unknown mint in Recent activity, so a spoofed USDC never reads as the real one", () => {
    const spoofed = "9xQeWvG816bUx9EPfEZq1tWyT4a7edP1Y2KkkMT7VQSw";
    seedTransactions({
      data: {
        transactions: [PAYMENT, { ...PAYMENT, id: "xfr_spoofed", token: spoofed }],
        nextCursor: null,
      },
    });
    renderOverview();

    const badges = requireSection("activity").querySelectorAll("[data-unknown-mint]");
    expect(Array.from(badges, (badge) => badge.getAttribute("data-unknown-mint"))).toEqual([
      spoofed,
    ]);
  });

  it("asks for a first wallet in the activity list while the wallet read is empty", () => {
    mocks.workspace.flags.payments = false;
    renderOverview({ wallets: [] });
    expect(
      screen.getByText("Create your first wallet to start tracking balances and activity.")
    ).toBeTruthy();
    expect(screen.queryByRole("link", { name: "View all activity" })).toBeNull();
  });
});

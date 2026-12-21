// @vitest-environment jsdom

import {
  UNIFIED_TRANSACTION_MODULES,
  type UnifiedTransaction,
} from "@sdp/types/unified-transactions";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaymentsIssuedTokenSymbol } from "@/app/(session)/dashboard/[projectId]/payments/payments-page.data";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import {
  dashboardDataResponse,
  sentDashboardRequests,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { dashboardRouter, resetDashboardNavigation } from "@/test/dashboard-navigation";
import { DashboardHeaderHost } from "@/test/dashboard-page-title";
import { testEarnOperation } from "@/test/earn-operations";
import { testEarnStrategy } from "@/test/earn-strategies";
import { EnglishI18n } from "@/test/i18n";
import { ISSUED_TOKEN, ISSUED_TOKEN_MINT } from "@/test/issued-tokens";
import { stubMatchMedia } from "@/test/media-queries";
import { required } from "@/test/required";
import { FreshSWRCache } from "@/test/swr";
import { restoreWindowLocation, setWindowPathname } from "@/test/window-location";
import { TransactionDetailWorkspace } from "./transaction-detail-workspace";
import { enabledPaymentTransactionKinds } from "./transaction-modules";
import type { TransactionsPageResult } from "./transactions-page.data";
import type { TransactionFilters } from "./transactions-query";
import { TransactionsWorkspace } from "./transactions-workspace";

vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/lib/use-solana-cluster", () => ({ useSolanaCluster: () => "devnet" }));

const TRANSACTIONS_PATH = "/dashboard/prj_test_sandbox/activity";

const ISSUED_TOKENS: Record<string, PaymentsIssuedTokenSymbol> = {
  [ISSUED_TOKEN_MINT]: ISSUED_TOKEN,
};

/** A payment row as the route sends it: a plain JSON object. */
const PAYMENT_WIRE = {
  id: "xfr_pay",
  module: "payments",
  kind: "pay",
  moduleId: "xfr_pay",
  moduleStatus: "confirmed",
  status: "succeeded",
  organizationId: "org_test",
  projectId: "prj_test",
  custodyWalletId: "cwlt_test",
  custodyWalletLabel: "Treasury",
  token: ISSUED_TOKEN_MINT,
  amount: "12.5",
  counterpartyId: "cpty_test",
  signature: "sig_pay",
  createdAt: "2026-09-15T10:00:00.000Z",
} as const;
const PAYMENT: UnifiedTransaction = PAYMENT_WIRE;

const DVP_LEG: UnifiedTransaction = {
  id: "dvp_trade:fund:a",
  module: "dvp",
  kind: "fund",
  moduleId: "dvp_trade",
  moduleStatus: "funded",
  status: "pending",
  organizationId: "org_test",
  projectId: "prj_test",
  custodyWalletId: null,
  custodyWalletLabel: null,
  token: null,
  amount: null,
  counterpartyId: null,
  signature: null,
  createdAt: "2026-09-14T10:00:00.000Z",
};

const EARN_LEGS: UnifiedTransaction[] = (["deposit", "withdraw"] as const).map((kind) => ({
  ...DVP_LEG,
  id: `earn_op:${kind}`,
  module: "earn",
  kind,
  moduleId: `earn_op_${kind}`,
  moduleStatus: "confirmed",
}));

function renderResults(result: TransactionsPageResult, filters: TransactionFilters) {
  return render(
    <FreshSWRCache>
      <EnglishI18n>
        <TransactionsWorkspace
          initialFilters={filters}
          initialResult={result}
          issuedTokensByMint={ISSUED_TOKENS}
          wallets={[]}
          counterparties={[{ id: "cpty_test", name: "Acme Treasury" }]}
          modules={UNIFIED_TRANSACTION_MODULES}
          paymentKinds={enabledPaymentTransactionKinds({ ramps: true })}
        />
      </EnglishI18n>
    </FreshSWRCache>
  );
}

function renderDetail(transaction: UnifiedTransaction) {
  return render(
    <FreshSWRCache>
      <EnglishI18n>
        <TransactionDetailWorkspace
          transaction={transaction}
          transfer={null}
          issuedTokensByMint={ISSUED_TOKENS}
        />
      </EnglishI18n>
    </FreshSWRCache>
  );
}

/** The table row whose type cell reads `kind`. */
function rowOf(kind: string): HTMLTableRowElement {
  return required(screen.getByText(kind).closest("tr"));
}

/** The status, amount, contact and wallet cells of the row whose type reads `kind`. */
function rowCells(kind: string) {
  const [status, , amount, contact, wallet] = within(rowOf(kind))
    .getAllByRole("cell")
    .map((cell) => cell.textContent);
  return { status, amount, contact, wallet };
}

beforeEach(() => {
  resetDashboardNavigation();
  stubMatchMedia();
  setWindowPathname(TRANSACTIONS_PATH);
});

afterEach(() => {
  cleanup();
  restoreWindowLocation();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("TransactionsResults", () => {
  it("shows a payment by its own status, with its token, contact and wallet named", () => {
    renderResults({ transactions: [PAYMENT], nextCursor: null }, { cursors: [] });

    expect(rowCells("Pay")).toEqual({
      status: "Confirmed",
      amount: "12.50 ACME",
      contact: "Acme Treasury",
      wallet: "Treasury",
    });
  });

  it("shows another module's row by its ledger status, with dashes for what it lacks", () => {
    renderResults({ transactions: [DVP_LEG], nextCursor: null }, { cursors: [] });

    expect(rowCells("Fund leg")).toEqual({
      status: "Pending",
      amount: "—",
      contact: "—",
      wallet: "—",
    });
  });

  it("prefers a wallet label, then the customer reference, then a shortened Solana address", () => {
    const address = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
    const activityWallet = { address, externalId: "customer_12345" };
    renderResults(
      {
        transactions: [
          { ...PAYMENT, activityWallet: { address } },
          { ...EARN_LEGS[0], activityWallet },
          { ...EARN_LEGS[1], activityWallet: { address } },
        ],
        nextCursor: null,
      },
      { scope: "all", cursors: [] }
    );
    expect(rowCells("Pay").wallet).toBe("Treasury");
    expect(rowCells("Earn deposit")).toMatchObject({ wallet: "customer_12345", contact: "—" });
    expect(rowCells("Earn withdrawal").wallet).toBe("9WzDXw…AWWM");
    expect(within(rowOf("Earn withdrawal")).getByTitle(address)).toBeDefined();
    cleanup();
    renderDetail({ ...PAYMENT, custodyWalletLabel: "  ", activityWallet: { address } });
    expect(screen.getByText("9WzDXw…AWWM")).toBeDefined();
  });

  it("shows strategy and owner together for customer deposits and withdrawals on desktop and mobile", () => {
    const activityWallet = { address: "owner", externalId: "customer_12345" };
    renderResults(
      {
        transactions: [
          { ...EARN_LEGS[0], activityWallet, strategyName: "Steakhouse" },
          { ...EARN_LEGS[1], activityWallet, strategyName: "Veda" },
        ],
        nextCursor: null,
      },
      { scope: "customers", cursors: [] }
    );
    expect(screen.getByRole("columnheader", { name: "Strategy" })).toBeDefined();
    expect(screen.queryByRole("columnheader", { name: "Contact" })).toBeNull();
    for (const [kind, name] of [
      ["Earn deposit", "Steakhouse"],
      ["Earn withdrawal", "Veda"],
    ]) {
      const [, mobile, , strategy, wallet] = within(rowOf(kind)).getAllByRole("cell");
      expect(strategy.textContent).toBe(name);
      expect(strategy.title).toBe(name);
      expect(wallet.textContent).toBe("customer_12345");
      expect(mobile.textContent).toContain(name);
      expect(mobile.textContent).toContain("customer_12345");
    }
  });

  it.each(["organization", "all"] as const)("keeps Contact for %s even on Earn rows", (scope) => {
    renderResults(
      {
        transactions: [{ ...EARN_LEGS[0], strategyName: "Steakhouse" }, PAYMENT],
        nextCursor: null,
      },
      { scope, cursors: [] }
    );
    expect(screen.getByRole("columnheader", { name: "Contact" })).toBeDefined();
    expect(screen.queryByRole("columnheader", { name: "Strategy" })).toBeNull();
    expect(rowCells("Earn deposit").contact).toBe("—");
    expect(screen.queryByText("Steakhouse")).toBeNull();
  });

  it("names Earn rows as Earn movements, apart from a Payments deposit", () => {
    renderResults({ transactions: [...EARN_LEGS], nextCursor: null }, { cursors: [] });

    expect(rowOf("Earn deposit")).toBeDefined();
    expect(rowOf("Earn withdrawal")).toBeDefined();
  });

  it("opens a transaction's page from its row, by click or Enter", () => {
    renderResults({ transactions: [PAYMENT, DVP_LEG], nextCursor: null }, { cursors: [] });

    fireEvent.click(screen.getByText("Pay"));
    expect(dashboardRouter.push).toHaveBeenLastCalledWith(`${TRANSACTIONS_PATH}/xfr_pay`);

    fireEvent.keyDown(rowOf("Fund leg"), { key: "Enter" });
    expect(dashboardRouter.push).toHaveBeenLastCalledWith(
      `${TRANSACTIONS_PATH}/dvp_trade%3Afund%3Aa`
    );
  });

  it("reads the next page with the cursor the API returned, and puts it in the URL", async () => {
    const fetchMock = stubDashboardFetch(() =>
      dashboardDataResponse(200, { transactions: [], nextCursor: null })
    );
    renderResults({ transactions: [PAYMENT], nextCursor: "cursor_2" }, { cursors: [] });

    fireEvent.click(screen.getByRole("button", { name: "Next page" }));

    await waitFor(() =>
      expect(sentDashboardRequests(fetchMock).map((request) => request.path)).toEqual([
        "/api/dashboard/payments/transactions?limit=25&scope=organization&cursor=cursor_2",
      ])
    );
    expect(window.location.search).toBe("?cursor=cursor_2&cursors=cursor_2");
  });

  it("gives a payment's page its explorer link and another module's page the way to it", () => {
    renderDetail(PAYMENT);
    expect(required(screen.getByText("View on explorer").closest("a")).getAttribute("href")).toBe(
      "https://explorer.solana.com/tx/sig_pay?cluster=devnet"
    );
    expect(screen.queryByText("View in Payments")).toBeNull();
    cleanup();

    renderDetail(DVP_LEG);
    expect(
      required(screen.getByText("View in Delivery vs Payments").closest("a")).getAttribute("href")
    ).toBe("/dashboard/prj_test_sandbox/markets/dvp/dvp_trade");
  });

  it("names an Earn movement's strategy, its direction and the way to the strategy", async () => {
    const operations = vi.spyOn(earnDashboardClient, "operations").mockResolvedValue({
      operations: [
        testEarnOperation({
          resourceRef: { kind: "earn.movement", id: "earn_op:deposit" },
          intent: {
            kind: "earn.deposit",
            strategyId: "earn_strategy_test",
            source: { walletId: "cwlt_test" },
            amount: { mint: ISSUED_TOKEN_MINT, value: "40" },
          },
        }),
      ],
      nextCursor: null,
    });
    vi.spyOn(earnDashboardClient, "discovery").mockResolvedValue({
      strategies: [testEarnStrategy({ name: "Steakhouse USDC" })],
      total: 1,
      page: 1,
      pageSize: 100,
    });
    renderDetail({ ...DVP_LEG, ...EARN_LEGS[0], token: ISSUED_TOKEN_MINT, amount: "40" });

    const strategy = await screen.findByRole("link", { name: "Steakhouse USDC" });
    expect(strategy.getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/markets/earn/earn_strategy_test"
    );
    expect(screen.getByText("Outbound")).toBeDefined();
    expect(operations).toHaveBeenCalledWith({
      movementId: "earn_op_deposit",
      limit: 1,
      scope: "all",
    });
  });

  it("calls a withdrawal's shares redeemed while its payout is unobserved", async () => {
    const shareMint = "ShareMint1111111111111111111111111111111111";
    vi.spyOn(earnDashboardClient, "operations").mockResolvedValue({
      operations: [
        testEarnOperation({
          kind: "earn.withdraw",
          resourceRef: { kind: "earn.movement", id: "earn_op_withdraw" },
          intent: {
            kind: "earn.withdraw",
            positionId: "treasury-position",
            amount: { kind: "all" },
          },
          result: {
            positionId: "treasury-position",
            strategyId: "earn_strategy_test",
            source: { walletId: "cwlt_test" },
            signature: "sig_withdraw",
            settledAmount: null,
            settlementOutcome: "delivered",
          },
        }),
      ],
      nextCursor: null,
    });
    vi.spyOn(earnDashboardClient, "discovery").mockResolvedValue({
      strategies: [testEarnStrategy({ name: "Test Vault", shareMint })],
      total: 1,
      page: 1,
      pageSize: 100,
    });
    // The ledger counts the shares when SDP could not observe the tokens that came back.
    const withdrawal: UnifiedTransaction = {
      ...DVP_LEG,
      id: "earn_op:withdraw",
      module: "earn",
      kind: "withdraw",
      moduleId: "earn_op_withdraw",
      moduleStatus: "finalized",
      status: "succeeded",
      token: shareMint,
      amount: "4",
    };
    render(
      <FreshSWRCache>
        <EnglishI18n>
          <DashboardHeaderHost>
            <TransactionDetailWorkspace
              transaction={withdrawal}
              transfer={null}
              issuedTokensByMint={ISSUED_TOKENS}
            />
          </DashboardHeaderHost>
        </EnglishI18n>
      </FreshSWRCache>
    );

    await screen.findByRole("link", { name: "Test Vault" });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "4.00 shares redeemed in Test Vault"
    );
  });

  it("counts an unfinished withdrawal's shares without calling them redeemed", async () => {
    const shareMint = "ShareMint1111111111111111111111111111111111";
    vi.spyOn(earnDashboardClient, "operations").mockResolvedValue({
      operations: [
        testEarnOperation({
          kind: "earn.withdraw",
          status: "settling",
          resourceRef: { kind: "earn.movement", id: "earn_op_withdraw" },
          intent: {
            kind: "earn.withdraw",
            positionId: "treasury-position",
            amount: { kind: "all" },
          },
          result: {
            positionId: "treasury-position",
            strategyId: "earn_strategy_test",
            source: { walletId: "cwlt_test" },
            signature: null,
            settledAmount: null,
            settlementOutcome: null,
          },
        }),
      ],
      nextCursor: null,
    });
    vi.spyOn(earnDashboardClient, "discovery").mockResolvedValue({
      strategies: [testEarnStrategy({ name: "Test Vault", shareMint })],
      total: 1,
      page: 1,
      pageSize: 100,
    });
    const requested: UnifiedTransaction = {
      ...DVP_LEG,
      id: "earn_op:withdraw",
      module: "earn",
      kind: "withdraw",
      moduleId: "earn_op_withdraw",
      moduleStatus: "requested",
      status: "pending",
      token: shareMint,
      amount: "4",
    };
    render(
      <FreshSWRCache>
        <EnglishI18n>
          <DashboardHeaderHost>
            <TransactionDetailWorkspace
              transaction={requested}
              transfer={null}
              issuedTokensByMint={ISSUED_TOKENS}
            />
          </DashboardHeaderHost>
        </EnglishI18n>
      </FreshSWRCache>
    );

    await screen.findByRole("link", { name: "Test Vault" });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("4.00 shares in Test Vault");
  });

  it("reads nothing from Earn for another module's row", () => {
    const operations = vi.spyOn(earnDashboardClient, "operations");
    renderDetail(PAYMENT);
    expect(operations).not.toHaveBeenCalled();
  });

  it("leaves the sender's fee off a deposit, and keeps a payment's own fee", () => {
    renderDetail({ ...PAYMENT, kind: "deposit" });
    expect(screen.queryByText("Network fee")).toBeNull();
    cleanup();
    renderDetail(PAYMENT);
    expect(screen.getByText("Network fee")).toBeDefined();
  });

  it("says activity is updating instead of empty, then reads the first page again", async () => {
    const fetchMock = stubDashboardFetch(() =>
      dashboardDataResponse(200, {
        transactions: [PAYMENT_WIRE],
        nextCursor: null,
        depositSync: { status: "current", syncedAt: "2026-12-15T10:00:00.000Z" },
      })
    );
    renderResults(
      {
        transactions: [],
        nextCursor: null,
        depositSync: { status: "updating", syncedAt: null },
      },
      { cursors: [] }
    );

    expect(screen.getByText("Updating activity")).toBeDefined();
    expect(screen.queryByText("No transactions found")).toBeNull();

    await waitFor(() => expect(screen.getAllByText("Acme Treasury").length).toBeGreaterThan(0), {
      timeout: 6_000,
    });
    expect(screen.queryByText("Updating activity")).toBeNull();
    expect(sentDashboardRequests(fetchMock).map((request) => request.path)).toEqual([
      "/api/dashboard/payments/transactions?limit=25&scope=organization",
    ]);
  }, 10_000);

  it("shows the empty state when nothing matches", () => {
    renderResults({ transactions: [], nextCursor: null }, { module: "earn", cursors: [] });
    expect(screen.getByText("No transactions found")).toBeDefined();
  });
});

// @vitest-environment jsdom

import {
  UNIFIED_TRANSACTION_MODULES,
  type UnifiedTransaction,
} from "@sdp/types/unified-transactions";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { Suspense } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaymentsIssuedTokenSymbol } from "@/app/(session)/dashboard/[projectId]/payments/payments-page.data";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { DashboardReadSeeds } from "@/lib/dashboard-read-seed";
import { seedDashboardRead } from "@/lib/seed-dashboard-read";
import { stubClerkSession } from "@/test/clerk";
import {
  dashboardDataResponse,
  dashboardErrorResponse,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { dashboardRouter, resetDashboardNavigation } from "@/test/dashboard-navigation";
import { EnglishI18n } from "@/test/i18n";
import { ISSUED_TOKEN, ISSUED_TOKEN_MINT } from "@/test/issued-tokens";
import { stubMatchMedia } from "@/test/media-queries";
import { required } from "@/test/required";
import {
  LEDGER_DVP_LEG,
  LEDGER_PAYMENT,
  PAYMENT_TRANSFER,
  renderTransactionsWorkspace,
} from "@/test/transactions";
import { walletsWorkspace } from "@/test/wallets";
import { restoreWindowLocation, setWindowPathname } from "@/test/window-location";
import type { PaymentTransferDetail } from "./transaction-detail.data";
import { TransactionDetailWorkspace } from "./transaction-detail-workspace";
import { enabledPaymentTransactionKinds } from "./transaction-modules";
import type { TransactionsPageResult } from "./transactions-page.data";
import type { TransactionFilters } from "./transactions-query";

vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/lib/use-solana-cluster", () => ({ useSolanaCluster: () => "devnet" }));

const TRANSACTIONS_PATH = "/dashboard/prj_test_sandbox/payments/transactions";

const ISSUED_TOKENS: Record<string, PaymentsIssuedTokenSymbol> = {
  [ISSUED_TOKEN_MINT]: ISSUED_TOKEN,
};

function renderResults(result: TransactionsPageResult, filters: TransactionFilters) {
  return renderTransactionsWorkspace(
    {
      initialFilters: filters,
      issuedTokensByMint: ISSUED_TOKENS,
      wallets: [],
      counterparties: [{ id: "cpty_test", name: "Acme Treasury" }],
      modules: UNIFIED_TRANSACTION_MODULES,
      paymentKinds: enabledPaymentTransactionKinds({ ramps: true }),
    },
    result
  );
}

/** A payment's page as its route renders it, its transfer seeded when the route read one. */
async function renderPayment(
  transaction: UnifiedTransaction,
  seeded: PaymentTransferDetail | null
) {
  const Workspace = walletsWorkspace("member");
  const transferKey = paymentsQueryKeys.paymentTransfer({ transferId: transaction.moduleId });
  const seeds = seeded === null ? [] : [seedDashboardRead(transferKey, Promise.resolve(seeded))];
  await act(async () => {
    render(
      <Workspace>
        <DashboardReadSeeds seeds={seeds}>
          <Suspense fallback={null}>
            <TransactionDetailWorkspace
              transaction={transaction}
              issuedTokensByMint={ISSUED_TOKENS}
            />
          </Suspense>
        </DashboardReadSeeds>
      </Workspace>
    );
  });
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
  stubClerkSession();
  setWindowPathname(TRANSACTIONS_PATH);
});

afterEach(() => {
  cleanup();
  restoreWindowLocation();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("TransactionsResults", () => {
  it("shows a payment by its own status, with its token, contact and wallet named", async () => {
    await renderResults({ transactions: [LEDGER_PAYMENT], nextCursor: null }, { cursors: [] });

    expect(rowCells("Pay")).toEqual({
      status: "Confirmed",
      amount: "12.50 ACME",
      contact: "Acme Treasury",
      wallet: "Treasury",
    });
  });

  it("shows another module's row by its ledger status, with dashes for what it lacks", async () => {
    await renderResults({ transactions: [LEDGER_DVP_LEG], nextCursor: null }, { cursors: [] });

    expect(rowCells("Fund leg")).toEqual({
      status: "Pending",
      amount: "—",
      contact: "—",
      wallet: "—",
    });
  });

  it("opens a transaction's page from its row, by click or Enter", async () => {
    await renderResults(
      { transactions: [LEDGER_PAYMENT, LEDGER_DVP_LEG], nextCursor: null },
      { cursors: [] }
    );

    fireEvent.click(screen.getByText("Pay"));
    expect(dashboardRouter.push).toHaveBeenLastCalledWith(`${TRANSACTIONS_PATH}/xfr_pay`);

    fireEvent.keyDown(rowOf("Fund leg"), { key: "Enter" });
    expect(dashboardRouter.push).toHaveBeenLastCalledWith(
      `${TRANSACTIONS_PATH}/dvp_trade%3Afund%3Aa`
    );
  });

  it("shows the empty state when nothing matches", async () => {
    await renderResults({ transactions: [], nextCursor: null }, { module: "earn", cursors: [] });
    expect(screen.getByText("No transactions found")).toBeDefined();
  });
});

describe("a transaction's page", () => {
  it("gives another module's row the way to its own page", () => {
    render(
      <EnglishI18n>
        <TransactionDetailWorkspace
          transaction={LEDGER_DVP_LEG}
          issuedTokensByMint={ISSUED_TOKENS}
        />
      </EnglishI18n>
    );
    expect(
      required(screen.getByText("View in Delivery vs Payments").closest("a")).getAttribute("href")
    ).toBe("/dashboard/prj_test_sandbox/markets/dvp/dvp_trade");
  });

  it("shows a payment as its transfer now stands, not as the ledger last listed it", async () => {
    await renderPayment(
      { ...LEDGER_PAYMENT, moduleStatus: "processing", status: "pending", signature: null },
      { ...PAYMENT_TRANSFER, status: "completed", signature: "sig_transfer" }
    );

    expect(screen.getByText("Completed")).toBeDefined();
    expect(screen.queryByText("Processing")).toBeNull();
    expect(required(screen.getByText("View on explorer").closest("a")).getAttribute("href")).toBe(
      "https://explorer.solana.com/tx/sig_transfer?cluster=devnet"
    );
    expect(screen.queryByText("View in Payments")).toBeNull();
  });

  it("keeps a payment's ledger record when its transfer cannot be read, and reads it again on retry", async () => {
    let answer = () => dashboardErrorResponse(503, "Upstream timed out");
    stubDashboardFetch(() => answer());
    await renderPayment(LEDGER_PAYMENT, null);

    const failed = await screen.findByRole("alert");
    expect(failed.textContent).toContain("Couldn't load this payment's details");
    expect(screen.getByText("Confirmed")).toBeDefined();
    expect(screen.getByText("12.50 ACME")).toBeDefined();
    expect(screen.getByText("sig_pay")).toBeDefined();
    expect(screen.queryByText("Network fee")).toBeNull();
    answer = () => dashboardDataResponse(200, { transfer: PAYMENT_TRANSFER });
    fireEvent.click(within(failed).getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("Network fee")).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

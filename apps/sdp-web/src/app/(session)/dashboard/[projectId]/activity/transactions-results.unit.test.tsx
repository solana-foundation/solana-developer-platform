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
import type { PaymentTransferDetail } from "./transaction-detail.data";
import { TransactionDetailWorkspace } from "./transaction-detail-workspace";
import { enabledPaymentTransactionKinds } from "./transaction-modules";
import type { TransactionsPageResult } from "./transactions-page.data";
import type { TransactionFilters } from "./transactions-query";
import { TransactionsWorkspace } from "./transactions-workspace";

vi.mock("next/navigation", () => import("@/test/next-navigation"));
const flags = vi.hoisted(() => ({
  earn: true,
  markets: true,
  payments: true,
  custody: true,
  issuance: true,
}));
vi.mock("@/contexts/dashboard-workspace-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/dashboard-workspace-context")>()),
  useOptionalDashboardWorkspace: () => ({ flags }),
  useCanWrite: () => false,
}));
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

function renderResults(
  result: TransactionsPageResult,
  filters: TransactionFilters,
  lockedModule?: "payments"
) {
  return render(
    <FreshSWRCache>
      <EnglishI18n>
        <TransactionsWorkspace
          lockedModule={lockedModule}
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

function renderDetail(
  transaction: UnifiedTransaction,
  transfer: PaymentTransferDetail | null = null
) {
  return render(
    <FreshSWRCache>
      <EnglishI18n>
        <TransactionDetailWorkspace
          transaction={transaction}
          transfer={transfer}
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

/** The status, amount, detail and wallet cells of the row whose type reads `kind`. */
function rowCells(kind: string) {
  const [status, , amount, detail, wallet] = within(rowOf(kind))
    .getAllByRole("cell")
    .map((cell) => cell.textContent);
  return { status, amount, detail, wallet };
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
    renderResults(
      { transactions: [PAYMENT], nextCursor: null },
      { module: "payments", cursors: [] },
      "payments"
    );
    expect(screen.getByRole("columnheader", { name: "Contact" })).toBeDefined();

    expect(screen.getAllByRole("link", { name: "Acme Treasury" })[0].getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/payments/counterparty/cpty_test"
    );
    expect(rowCells("Pay")).toEqual({
      status: "Confirmed",
      amount: "12.50 ACME",
      detail: "Acme Treasury",
      wallet: "Treasury",
    });
  });

  it("shows another module's row by its ledger status, with dashes for what it lacks", () => {
    renderResults({ transactions: [DVP_LEG], nextCursor: null }, { cursors: [] });

    expect(rowCells("Fund leg")).toEqual({
      status: "Pending",
      amount: "—",
      detail: "Delivery vs Payments",
      wallet: "—",
    });
  });

  it("routes the sender, recipient and proof independently and keeps bank text local", () => {
    const address = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
    const destination = "7wypbXVTaH34BPxTPJhab11GjCFfpALd9PUtZtaEgoQ8";
    const transfer: PaymentTransferDetail = {
      id: PAYMENT.id,
      custodyWalletId: PAYMENT.custodyWalletId,
      providerWalletId: "provider",
      status: "finalized",
      signature: PAYMENT.signature,
      rampsMemo: {},
      direction: "outbound",
      source: address,
      destination,
    };
    renderDetail({ ...PAYMENT, activityWallet: { address } }, transfer);
    expect(screen.getByRole("link", { name: "9WzDXw…AWWM" }).getAttribute("href")).toContain(
      "/wallets/cwlt_test"
    );
    expect(screen.getByRole("link", { name: "7wypbX…goQ8" }).getAttribute("href")).toContain(
      "/cpty_test"
    );
    expect(screen.getByRole("link", { name: "sig_pay" }).getAttribute("href")).toContain(
      "/tx/sig_pay?cluster=devnet"
    );
    cleanup();
    const bank = "bank_account_reference_123456";
    renderDetail({ ...PAYMENT, counterpartyId: null }, { ...transfer, source: bank });
    expect(screen.getByText(bank).closest("a")).toBeNull();
    const explorer = screen.getByRole("link", { name: "7wypbX…goQ8" });
    expect(explorer.getAttribute("href")).toContain(`/address/${destination}?cluster=devnet`);
    expect(explorer.getAttribute("target")).toBe("_blank");
  });

  it.each(["onramp", "offramp"] as const)(
    "opens the %s provider address in Explorer and the fiat recipient in Contacts",
    (kind) => {
      const wallet = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
      const provider = "7wypbXVTaH34BPxTPJhab11GjCFfpALd9PUtZtaEgoQ8";
      const inbound = kind === "onramp";
      renderDetail(
        { ...PAYMENT_WIRE, kind, activityWallet: { address: wallet } },
        {
          id: PAYMENT.id,
          type: kind,
          custodyWalletId: PAYMENT.custodyWalletId,
          providerWalletId: "provider",
          status: "finalized",
          signature: PAYMENT.signature,
          rampsMemo: {},
          counterpartyDisplayName: "Acme Treasury",
          direction: inbound ? "inbound" : "outbound",
          source: inbound ? provider : wallet,
          destination: inbound ? wallet : provider,
        }
      );
      expect(screen.getByRole("link", { name: "7wypbX…goQ8" }).getAttribute("href")).toContain(
        `/address/${provider}?cluster=devnet`
      );
      expect(screen.getByRole("link", { name: "Acme Treasury" }).getAttribute("href")).toContain(
        "/payments/counterparty/cpty_test"
      );
      expect(screen.getByRole("link", { name: "9WzDXw…AWWM" }).getAttribute("href")).toContain(
        "/wallets/cwlt_test"
      );
    }
  );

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
    expect(rowCells("Deposit")).toMatchObject({ wallet: "customer_12345", detail: "Earn" });
    expect(rowCells("Withdrawal").wallet).toBe("9WzDXw…AWWM");
    for (const link of within(rowOf("Withdrawal")).getAllByRole("link", { name: "9WzDXw…AWWM" })) {
      expect(link.closest("[title]")?.getAttribute("title")).toBe(address);
    }
    cleanup();
    renderDetail({ ...PAYMENT, custodyWalletLabel: "  ", activityWallet: { address } });
    expect(screen.getByText("9WzDXw…AWWM")).toBeDefined();
  });

  it.each(["organization", "customers", "all"] as const)(
    "shows Movement and module Type in global %s activity",
    (scope) => {
      const activityWallet = { address: "owner", externalId: "customer_12345" };
      const rows = EARN_LEGS.map((leg) =>
        scope === "organization"
          ? { ...leg, custodyWalletLabel: "Treasury" }
          : { ...leg, activityWallet }
      );
      renderResults(
        {
          transactions: scope === "customers" ? rows : [...rows, PAYMENT],
          nextCursor: null,
        },
        { scope, cursors: [] }
      );
      expect(screen.getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual([
        "Status",
        "Movement",
        "Amount",
        "Type",
        "Wallet",
        "Created",
      ]);
      expect(screen.queryByText("Acme Treasury")).toBeNull();
      if (scope !== "customers") expect(rowCells("Pay").detail).toBe("Payments");
      for (const kind of ["Deposit", "Withdrawal"]) {
        const [, mobile, , type, wallet] = within(rowOf(kind)).getAllByRole("cell");
        expect(type.textContent).toBe("Earn");
        expect(wallet.textContent).toBe(scope === "organization" ? "Treasury" : "customer_12345");
        expect(mobile.textContent).toContain("Earn");
        expect(mobile.textContent).toContain(wallet.textContent);
      }
    }
  );

  it("gives the movement its own native link alongside the wallet and token links", () => {
    renderResults({ transactions: [PAYMENT, DVP_LEG], nextCursor: null }, { cursors: [] });
    expect(screen.getByRole("link", { name: "Pay" }).getAttribute("href")).toBe(
      `${TRANSACTIONS_PATH}/xfr_pay`
    );
    expect(screen.getByRole("link", { name: "Fund leg" }).getAttribute("href")).toBe(
      `${TRANSACTIONS_PATH}/dvp_trade%3Afund%3Aa`
    );
    expect(screen.getByRole("link", { name: "ACME" }).getAttribute("href")).toBe(
      `/dashboard/prj_test_sandbox/issuance/${ISSUED_TOKEN.id}`
    );
    expect(document.querySelector("a a, a button, button a")).toBeNull();
  });

  it("keeps customer, custody, and copy actions separate in All", async () => {
    const address = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
    const activityWallet = { address, externalId: "customer_12345" };
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    renderResults(
      {
        transactions: [
          { ...PAYMENT, activityWallet },
          { ...EARN_LEGS[0], activityWallet },
        ],
        nextCursor: null,
      },
      { scope: "all", cursors: [] }
    );
    const earn = within(rowOf("Deposit"));
    const links = earn.getAllByRole("link", { name: "customer_12345" });
    expect(links).toHaveLength(2);
    for (const link of links)
      expect(link.getAttribute("href")).toBe(
        `/dashboard/prj_test_sandbox/markets/earn?tab=customers&customers=all&customer=${address}`
      );
    expect(earn.getByRole("link", { name: "Deposit" }).getAttribute("href")).toContain(
      "?scope=all"
    );
    expect(
      within(rowOf("Pay")).getAllByRole("link", { name: "Treasury" })[0].getAttribute("href")
    ).toBe("/dashboard/prj_test_sandbox/wallets/cwlt_test");
    fireEvent.click(earn.getAllByRole("button", { name: /copy wallet address/i })[0]);
    expect(writeText).toHaveBeenCalledWith(address);
    expect(dashboardRouter.push).not.toHaveBeenCalled();
  });

  it("keeps the customer label without a link when Earn is unavailable", () => {
    const address = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
    flags.earn = false;
    try {
      renderResults(
        {
          transactions: [
            { ...EARN_LEGS[0], activityWallet: { address, externalId: "customer_12345" } },
          ],
          nextCursor: null,
        },
        { scope: "all", cursors: [] }
      );
      expect(rowCells("Deposit").wallet).toBe("customer_12345");
      expect(screen.queryByRole("link", { name: "customer_12345" })).toBeNull();
    } finally {
      flags.earn = true;
    }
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

    await waitFor(() => expect(rowCells("Pay").detail).toBe("Payments"), {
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

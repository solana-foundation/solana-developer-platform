// @vitest-environment jsdom

import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import type { SdpReleaseChannel } from "@sdp/types/release-channels";
import type { UnifiedTransaction } from "@sdp/types/unified-transactions";
import { SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type State, SWRConfig, unstable_serialize } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TransactionsPageResult } from "@/app/(session)/dashboard/[projectId]/activity/transactions-page.data";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { stubClerkSession } from "@/test/clerk";
import {
  dashboardDataResponse,
  dashboardErrorResponse,
  sentDashboardRequests,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import {
  dashboardRouter,
  resetDashboardNavigation,
  setDashboardUrl,
} from "@/test/dashboard-navigation";
import { setReducedMotion, stubMatchMedia } from "@/test/media-queries";
import { SANDBOX_PROJECT } from "@/test/projects";
import { required } from "@/test/required";
import { syntheticWalletAddress, WalletsTestWorkspace } from "@/test/wallets";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import { restoreWindowLocation, setWindowPathname } from "@/test/window-location";
import type { WalletPageView, WalletTab } from "./wallet-detail.shared";
import { WalletDetailView } from "./wallet-detail-view";
import { walletLedgerQuery } from "./wallet-ledger";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const USDC = WELL_KNOWN_TOKENS.USDC;
// The balances below carry no API price, so USDC is valued by its mint.
const USDC_MINT = requiredWellKnownMint("USDC", "devnet");
const USDC_BALANCE: CustodyWalletTokenBalance = {
  token: USDC.symbol,
  mint: USDC_MINT,
  amount: "4000000000",
  uiAmount: "4000",
  decimals: USDC.mints.devnet.decimals,
};
const WALLET_PATH = `/dashboard/${SANDBOX_PROJECT.id}/wallets/wallet_one`;
const LEDGER_PATH = "/api/dashboard/payments/transactions";

const OUTGOING_ROW = {
  id: "xfr_7c1c0000c1c7",
  module: "payments",
  kind: "pay",
  moduleId: "xfr_7c1c0000c1c7",
  moduleStatus: "finalized",
  status: "succeeded",
  organizationId: "org_test",
  projectId: SANDBOX_PROJECT.id,
  custodyWalletId: "cwlt_one",
  custodyWalletLabel: "Settlement Fireblocks",
  token: USDC_MINT,
  amount: "500",
  counterpartyId: null,
  signature: null,
  createdAt: "2026-09-11T00:00:00.000Z",
} satisfies UnifiedTransaction;

const INCOMING_ROW = {
  ...OUTGOING_ROW,
  id: "xfr_a0460000a2a63",
  kind: "deposit",
  moduleId: "xfr_a0460000a2a63",
  amount: "1250",
  createdAt: "2026-09-10T00:00:00.000Z",
} satisfies UnifiedTransaction;

const wallet: WalletPageView = {
  walletId: "wallet_one",
  custodyWalletId: "cwlt_one",
  name: "Settlement Fireblocks",
  label: "Settlement Fireblocks",
  publicKey: syntheticWalletAddress(1),
  provider: "fireblocks",
  providerName: "Fireblocks",
  purposeLabel: "Transfers",
  createdAt: "2026-06-30T00:00:00.000Z",
  isRuntimeExecutionAllowed: true,
  supportsSignerCheck: true,
  connection: null,
  canManageCustody: true,
};

/** The ledger's answer; its rows stay plain JSON so the stub can serve them. */
function page(
  transactions: (typeof OUTGOING_ROW | typeof INCOMING_ROW)[],
  nextCursor: string | null = null,
  depositSync: { status: "updating" | "current"; syncedAt: string | null } | undefined = undefined
) {
  const body = { transactions, nextCursor };
  // JSON has no undefined, so a page without freshness leaves the field out.
  return depositSync === undefined ? body : { ...body, depositSync };
}

/** The ledger reads sent, leaving out the page's balance stream. */
function ledgerRequests(fetchMock: Parameters<typeof sentDashboardRequests>[0]) {
  return sentDashboardRequests(fetchMock)
    .map((request) => new URL(request.path, "https://dashboard.test"))
    .filter((url) => url.pathname === LEDGER_PATH);
}

/** Serves `answer` for every ledger read. */
function stubLedger(answer: () => Response) {
  return stubDashboardFetch(() => answer());
}

/** Serves `result` for every ledger read. */
function serveLedger(result: ReturnType<typeof page>) {
  return stubLedger(() => dashboardDataResponse(200, result));
}

/**
 * Renders the wallet's page on `tab` over an SWR cache the test may seed, as a later visit
 * finds what an earlier one read.
 */
async function renderView(
  view: WalletPageView,
  tab: WalletTab,
  cachedActivity: TransactionsPageResult | null,
  {
    releaseChannel = "stable",
    balances = [USDC_BALANCE],
  }: { releaseChannel?: SdpReleaseChannel; balances?: CustodyWalletTokenBalance[] } = {}
) {
  const url = tab === "overview" ? WALLET_PATH : `${WALLET_PATH}?tab=${tab}`;
  setDashboardUrl(url, { walletId: "wallet_one" });
  setWindowPathname(url);
  const cache = new Map<string, State>();
  if (cachedActivity !== null) {
    const query = walletLedgerQuery("cwlt_one", tab === "overview" ? 5 : 50);
    cache.set(unstable_serialize(paymentsQueryKeys.transactions({ query })), {
      data: cachedActivity,
    });
  }
  await act(async () => {
    render(
      <WalletsTestWorkspace organizationRole="admin" releaseChannel={releaseChannel}>
        <SWRConfig
          value={{ provider: () => cache, shouldRetryOnError: false, dedupingInterval: 0 }}
        >
          <WalletDetailView
            wallet={view}
            balancesPromise={Promise.resolve({ balances, error: null })}
            issuedTokensPromise={Promise.resolve({})}
            issuanceEnabled
          />
        </SWRConfig>
      </WalletsTestWorkspace>
    );
  });
}

/** The row of the activity table whose type reads `kind`, once the ledger has rendered it. */
async function activityRow(kind: string): Promise<HTMLElement> {
  return required((await screen.findByText(kind)).closest<HTMLElement>("tr"));
}

/** The wallet's total balance, once its balances have resolved. */
async function walletBalance(): Promise<HTMLElement> {
  await screen.findAllByText("$4,000.00");
  return required(document.querySelector<HTMLElement>("[data-wallet-balance]"));
}

beforeEach(() => {
  resetDashboardNavigation();
  stubClerkSession();
  stubMatchMedia();
  // The balance figure stands at once, so each test reads it whole (`usd-count-up` tests the count).
  setReducedMotion(true);
});

afterEach(() => {
  setReducedMotion(false);
  cleanup();
  restoreWindowLocation();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Overview", () => {
  it.each([
    ["fireblocks", "0", "0", true, "0.00 SOL"],
    ["fireblocks", "9999999", "0.009999999", true, "<0.01 SOL"],
    ["fireblocks", "10000000", "0.01", false, ""],
    ["privy", "0", "0", false, ""],
  ] as const)(
    "shows the fee warning for %s with %s native lamports: %s",
    async (provider, amount, uiAmount, warn, shown) => {
      serveLedger(page([]));
      await renderView({ ...wallet, provider }, "overview", null, {
        balances: [
          { token: "SOL", mint: SOL_MINT, decimals: 9, amount, uiAmount },
          { ...USDC_BALANCE, token: "SOL" },
        ],
      });
      expect(Boolean(screen.queryByText(/Low SOL balance/))).toBe(warn);
      if (warn)
        // The list rule: two places, and dust under a hundredth reads "<0.01", never "0.01".
        expect(screen.getByText(/Low SOL balance/).textContent).toContain(` ${shown}`);
    }
  );

  it("shows the empty token and activity states on a new wallet", async () => {
    serveLedger(page([]));
    await renderView(wallet, "overview", null, { releaseChannel: "beta", balances: [] });

    expect(await screen.findByText("No tokens yet")).toBeTruthy();
    expect(await screen.findByText("No activity yet")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "View all activity" }));
    expect(await screen.findByRole("link", { name: "Open in Activity" })).toBeTruthy();
    expect(await screen.findByText("No activity yet")).toBeTruthy();
  });

  it("does not treat missing native balance data as zero SOL", async () => {
    serveLedger(page([]));
    await renderView(wallet, "overview", null);
    expect(screen.queryByText(/Low SOL balance/)).toBeNull();
  });

  it("shows the balance and the recent activity, and opens the Activity tab from it", async () => {
    const fetchMock = serveLedger(page([OUTGOING_ROW, INCOMING_ROW]));
    await renderView(wallet, "overview", null);

    expect((await walletBalance()).textContent).toBe("$4,000.00");
    expect(screen.getByText("Active")).toBeTruthy();
    expect((await activityRow("Pay")).textContent).toContain("500.00 USDC");
    expect((await activityRow("Deposit")).textContent).toContain("1,250.00 USDC");
    expect(ledgerRequests(fetchMock)[0]?.search).toBe("?custodyWalletId=cwlt_one&limit=5");

    fireEvent.click(screen.getByRole("button", { name: "View all activity" }));

    expect(window.location.search).toBe("?tab=activity");
    expect(await screen.findByRole("link", { name: "Open in Activity" })).toBeTruthy();
  });

  it("shows the provider and purpose, and lists the held token with its mint", async () => {
    serveLedger(page([]));
    await renderView(wallet, "overview", null);

    const mint = await screen.findByText("4zMM...ncDU");
    const tokens = mint.closest<HTMLElement>("[data-wallet-tokens]");
    if (tokens === null) throw new Error("Expected the mint inside the tokens table");
    const row = mint.closest<HTMLElement>("tr");
    if (row === null) throw new Error("Expected the mint inside a token row");
    expect(within(row).getByText("USDC")).toBeTruthy();
    expect(within(row).getByText("$4,000.00")).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Copy usdc mint" })).toBeTruthy();
    expect(within(tokens).getAllByRole("row")).toHaveLength(2);

    const facts = [...document.querySelectorAll("[data-record-fact]")].map((fact) => {
      const label = fact.querySelector("dt");
      const value = fact.querySelector("dd");
      if (label === null || value === null) throw new Error("Expected a label and a value");
      return [label.textContent, value.textContent];
    });
    expect(facts).toEqual(
      expect.arrayContaining([
        ["Provider", "Fireblocks"],
        ["Purpose", "Transfers"],
      ])
    );
  });

  // A vault's receipt token is no well-known token: the API labels it with its own mint and
  // prices nothing on devnet, so the row reads the wallet's Earn holding for both.
  it("names an Earn receipt token and values it in its deposit token", async () => {
    const shareMint = syntheticWalletAddress(9);
    // Off the shelf, so discovery does not name it: the wallet's own holding does.
    vi.spyOn(earnDashboardClient, "discovery").mockResolvedValue({
      strategies: [],
      total: 0,
      page: 1,
      pageSize: 100,
    });
    const positions = vi.spyOn(earnDashboardClient, "positions").mockResolvedValue({
      positions: [
        {
          id: "position_one",
          provider: "kamino",
          providerReference: "vault",
          label: "Steakhouse USDC",
          tokenMint: USDC_MINT,
          shareMint,
          createdAt: "2026-12-07T00:00:00.000Z",
          closedAt: null,
          feeSponsored: false,
          shares: "15",
          tokenValue: "15.02",
          source: { walletId: "cwlt_one" },
          costBasisKnown: true,
          costBasis: "15",
          earned: "0.02",
        },
      ],
      hasMore: false,
      nextCursor: null,
      coverage: "sdp_tracked_positions",
    });
    serveLedger(page([{ ...INCOMING_ROW, token: shareMint, amount: "15" }]));
    await renderView(wallet, "overview", null, {
      releaseChannel: "beta",
      balances: [
        // Quoted, as the API quotes devnet USDC at its mainnet price.
        { ...USDC_BALANCE, usdPrice: 1, usdValue: 4000 },
        { token: shareMint, mint: shareMint, amount: "15000000", uiAmount: "15", decimals: 6 },
      ],
    });

    const tokens = required(
      (await screen.findByText("15.00 shares")).closest<HTMLElement>("[data-wallet-tokens]")
    );
    const row = required(within(tokens).getByText("Steakhouse USDC").closest<HTMLElement>("tr"));
    expect(within(row).getByText("15.00 shares")).toBeTruthy();
    expect(within(row).getByText("15.02 USDC")).toBeTruthy();
    expect(within(row).queryByText(shareMint)).toBeNull();
    expect(within(row).queryByText("Unknown mint")).toBeNull();
    // The total counts the shares at their USDC value times USDC's quoted price.
    await waitFor(() =>
      expect(required(document.querySelector("[data-wallet-balance]")).textContent).toBe(
        "$4,015.02"
      )
    );
    // Recent activity names the receipt token from the same holding, not its mint.
    const activity = await activityRow("Deposit");
    expect(activity.textContent).toContain("15.00 Steakhouse USDC");
    expect(within(activity).queryByText("Unknown mint")).toBeNull();
    // One holdings read serves the total, the row and the activity, by the custody wallet id.
    expect(positions).toHaveBeenCalledExactlyOnceWith({ walletId: "cwlt_one", limit: 100 });
  });

  // Stable runs neither Ramps nor Issuance, so the band names Payments alone.
  it("names the connection the wallet signs through and links it", async () => {
    serveLedger(page([]));
    await renderView(
      {
        ...wallet,
        provider: "privy",
        providerName: "Privy",
        connection: { label: "Treasury app", href: "/dashboard/prj/integrations/privy/c" },
      },
      "overview",
      null
    );

    expect(
      await screen.findByText("This wallet can sign payments. It signs through Treasury app.")
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "Treasury app" }).getAttribute("href")).toBe(
      "/dashboard/prj/integrations/privy/c"
    );
  });

  it("opens a row's transaction page, as every activity list does", async () => {
    serveLedger(page([OUTGOING_ROW, INCOMING_ROW]));
    await renderView(wallet, "overview", null);

    fireEvent.click(await screen.findByText("Pay"));

    expect(dashboardRouter.push).toHaveBeenLastCalledWith(
      `/dashboard/${SANDBOX_PROJECT.id}/activity/${OUTGOING_ROW.id}`
    );
  });

  // A balance names its token from the token's own metadata, which can say "USDC".
  it("marks a token that is neither well known nor issued, whatever it calls itself", async () => {
    const spoof = syntheticWalletAddress(9);
    serveLedger(page([OUTGOING_ROW, { ...INCOMING_ROW, token: spoof }]));
    await renderView(wallet, "overview", null, {
      balances: [{ ...USDC_BALANCE, mint: spoof }],
    });

    const row = await activityRow("Deposit");
    expect(row.textContent).toContain("1,250.00 USDC");
    expect(within(row).getByText("Unknown mint")).toBeTruthy();
    expect(within(await activityRow("Pay")).queryByText("Unknown mint")).toBeNull();
  });

  it("keeps the recent rows when a refresh fails, and says it failed", async () => {
    const fetchMock = stubLedger(() => dashboardErrorResponse(503, "upstream unavailable"));
    await renderView(wallet, "overview", page([OUTGOING_ROW, INCOMING_ROW]));

    await waitFor(() => expect(ledgerRequests(fetchMock)).not.toHaveLength(0));
    expect((await activityRow("Pay")).textContent).toContain("500.00 USDC");
    expect((await activityRow("Deposit")).textContent).toContain("1,250.00 USDC");
    expect(
      await screen.findByText("Couldn’t refresh activity. It may be out of date.")
    ).toBeTruthy();
  });

  it("says a refresh failed over an empty list too", async () => {
    const fetchMock = stubLedger(() => dashboardErrorResponse(503, "upstream unavailable"));
    await renderView(wallet, "overview", page([]));

    await waitFor(() => expect(ledgerRequests(fetchMock)).not.toHaveLength(0));
    expect(
      await screen.findByText("Couldn’t refresh activity. It may be out of date.")
    ).toBeTruthy();
  });

  it("says a restricted wallet cannot sign, and offers no faucet", async () => {
    serveLedger(page([]));
    await renderView({ ...wallet, isRuntimeExecutionAllowed: false }, "overview", null);

    expect(await screen.findByText("Restricted")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Get test funds" })).toBeNull();
  });
});

describe("Activity", () => {
  it("lists the wallet's newest ledger rows and points the full history at its ledger", async () => {
    const fetchMock = serveLedger(page([OUTGOING_ROW, INCOMING_ROW]));
    await renderView(wallet, "activity", null);

    expect(await activityRow("Pay")).toBeTruthy();
    expect(await activityRow("Deposit")).toBeTruthy();
    expect(ledgerRequests(fetchMock)[0]?.search).toBe("?custodyWalletId=cwlt_one&limit=50");
    expect(screen.queryByText(/latest 2 transactions/)).toBeNull();
    expect(screen.getByRole("link", { name: "Open in Activity" }).getAttribute("href")).toBe(
      `/dashboard/${SANDBOX_PROJECT.id}/activity?custodyWalletId=cwlt_one`
    );
  });

  it("says when older rows are only on Transactions", async () => {
    serveLedger(page([OUTGOING_ROW, INCOMING_ROW], "cursor_2"));
    await renderView(wallet, "activity", null);

    expect(await screen.findByText(/latest 2 transactions/)).toBeTruthy();
  });

  it("says activity is updating instead of empty while deposits are recorded", async () => {
    serveLedger(page([], null, { status: "updating", syncedAt: null }));
    await renderView(wallet, "activity", null);

    expect(await screen.findByText("Updating activity")).toBeTruthy();
  });
});

describe("Settings", () => {
  it("lets a signing wallet prove ownership", async () => {
    serveLedger(page([]));
    await renderView(wallet, "settings", null);

    expect(await screen.findByRole("button", { name: "Prove ownership" })).toHaveProperty(
      "disabled",
      false
    );
  });

  it("explains why a restricted wallet cannot prove ownership", async () => {
    serveLedger(page([]));
    await renderView({ ...wallet, isRuntimeExecutionAllowed: false }, "settings", null);

    expect(await screen.findByRole("button", { name: "Prove ownership" })).toHaveProperty(
      "disabled",
      true
    );
    expect(
      screen.getByText("This wallet cannot sign right now, so the check cannot run.")
    ).toBeTruthy();
  });
});

// @vitest-environment jsdom
import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { custodyQueryKeys } from "@/app/(session)/dashboard/[projectId]/wallets/custody-query-key";
import * as activityData from "@/app/(session)/dashboard/[projectId]/wallets/wallet-activity.data";
import * as balancesData from "@/app/(session)/dashboard/[projectId]/wallets/wallet-balances.data";
import { DashboardReadSeeds } from "@/lib/dashboard-read-seed";
import { type DashboardReadSeed, seedDashboardRead } from "@/lib/seed-dashboard-read";
import { stubClerkSession } from "@/test/clerk";
import { resetDashboardNavigation, setDashboardUrl } from "@/test/dashboard-navigation";
import { stubMatchMedia } from "@/test/media-queries";
import { SANDBOX_PROJECT } from "@/test/projects";
import { refreshFailedLine } from "@/test/read-status";
import { required } from "@/test/required";
import { syntheticWalletAddress, walletsWorkspace } from "@/test/wallets";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import type { WalletPageView } from "./wallet-detail.shared";
import { WalletOverviewTab } from "./wallet-overview-tab";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const UNAVAILABLE = "Tracked balances are unavailable right now. Showing wallet-reported balance.";

// A Sandbox Project runs on devnet, where the API prices nothing: USDC is valued by its mint.
const USDC_BALANCE: CustodyWalletTokenBalance = {
  token: WELL_KNOWN_TOKENS.USDC.symbol,
  mint: requiredWellKnownMint("USDC", "devnet"),
  amount: "4000000000",
  uiAmount: "4000",
  decimals: WELL_KNOWN_TOKENS.USDC.mints.devnet.decimals,
};

const wallet: WalletPageView = {
  walletId: "wallet_one",
  custodyWalletId: "cwlt_one",
  name: "Treasury",
  label: "Treasury",
  publicKey: syntheticWalletAddress(1),
  provider: "privy",
  providerName: "Privy",
  purposeLabel: null,
  createdAt: "2026-06-30T00:00:00.000Z",
  isRuntimeExecutionAllowed: true,
  supportsSignerCheck: true,
  connection: null,
  canManageCustody: true,
};

/**
 * Mounts the tab, awaiting the promises its parts suspend on. The returned `revisit` leaves the
 * tab and comes back to it, as switching tabs does.
 */
async function renderOverview(seeds: readonly DashboardReadSeed[]) {
  const issuedTokens = Promise.resolve({});
  const tab = (shown: boolean) => (
    <DashboardReadSeeds seeds={seeds}>
      {shown ? (
        <WalletOverviewTab
          wallet={wallet}
          issuedTokensPromise={issuedTokens}
          issuanceEnabled
          onViewAllActivity={() => {}}
        />
      ) : null}
    </DashboardReadSeeds>
  );
  const { rerender } = await act(async () =>
    render(tab(true), { wrapper: walletsWorkspace("admin") })
  );
  return async () => {
    rerender(tab(false));
    await act(async () => rerender(tab(true)));
  };
}

/** The Balance block, under its heading. */
function balanceBlock(): HTMLElement {
  return required(screen.getByRole("heading", { name: "Balance" }).closest("section"));
}

beforeEach(() => {
  resetDashboardNavigation();
  setDashboardUrl(`/dashboard/${SANDBOX_PROJECT.id}/wallets/wallet_one`, {
    walletId: "wallet_one",
  });
  stubClerkSession();
  stubMatchMedia();
  vi.spyOn(activityData, "fetchWalletActivity").mockResolvedValue({
    activityRows: [],
    activityError: null,
    activityNotice: null,
    hasMore: false,
  });
  vi.spyOn(balancesData, "fetchWalletBalance").mockRejectedValue(new Error("upstream unavailable"));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("WalletOverviewTab balance", () => {
  it("shows a dash and says the balance is unavailable when it has never been read", async () => {
    await renderOverview([]);

    expect(await within(balanceBlock()).findByText(UNAVAILABLE)).toBeTruthy();
    expect(within(balanceBlock()).getByText("—")).toBeTruthy();
  });

  it("keeps the last figure when a refresh fails, and says when it was read", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-30T12:00:00.000Z"));
    const revisit = await renderOverview([
      seedDashboardRead(
        custodyQueryKeys.walletBalances({ walletId: "wallet_one" }),
        Promise.resolve([USDC_BALANCE])
      ),
    ]);
    now.mockReturnValue(Date.parse("2026-12-01T12:00:00.000Z"));
    await revisit();

    expect(await within(balanceBlock()).findByText(refreshFailedLine("Nov 30, 2026"))).toBeTruthy();
    expect(required(balanceBlock().querySelector("[data-wallet-balance]")).textContent).toBe(
      "$4,000.00"
    );
  });
});

// @vitest-environment jsdom

import type { OrganizationRole } from "@sdp/types/roles";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import useSWR, { type Key } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stubClerkSession } from "@/test/clerk";
import { resetDashboardNavigation, setDashboardUrl } from "@/test/dashboard-navigation";
import { PRODUCTION_PROJECT } from "@/test/projects";
import { syntheticWalletAddress, walletsWorkspace } from "@/test/wallets";
import * as custodyActions from "./actions";
import { custodyQueryKeys } from "./custody-query-key";
import { WalletActionsMenu } from "./wallet-actions-menu";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

beforeEach(() => {
  resetDashboardNavigation();
  stubClerkSession();
  vi.spyOn(custodyActions, "readDevnetFaucetAssetsAction").mockResolvedValue([
    "sol",
    "usdc",
    "eurc",
    "pyusd",
    "usdg",
  ]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

type BalancesRead = () => Promise<Record<string, never[]>>;

/** A balances read sharing the page's SWR cache with the menu. */
function Balances({ swrKey, read }: { swrKey: Key; read: BalancesRead }) {
  useSWR(swrKey, read);
  return null;
}

const NO_BALANCES = { card: async () => ({}), page: async () => ({}) };

/** Mounts the menu beside the wallet cards' balances read and the wallet page's own. */
function renderMenu(
  reads: { card: BalancesRead; page: BalancesRead } = NO_BALANCES,
  {
    role = "admin",
    isRuntimeExecutionAllowed = true,
  }: { role?: OrganizationRole; isRuntimeExecutionAllowed?: boolean } = {}
) {
  render(
    <>
      <WalletActionsMenu
        walletAddress={syntheticWalletAddress(1)}
        walletId="wallet_1"
        walletLabel="Ops"
        isRuntimeExecutionAllowed={isRuntimeExecutionAllowed}
      />
      <Balances swrKey={custodyQueryKeys.walletCardBalances()} read={reads.card} />
      <Balances
        swrKey={custodyQueryKeys.walletBalances({ walletId: "wallet_1", readAt: 1 })}
        read={reads.page}
      />
    </>,
    { wrapper: walletsWorkspace(role) }
  );
  const user = userEvent.setup();
  const trigger = () => screen.getByRole("button", { name: "Wallet actions for Ops" });
  const open = async () => {
    await waitFor(() => expect(trigger().hasAttribute("disabled")).toBe(false));
    await user.click(trigger());
  };
  const choose = async (item: string) => {
    await open();
    await user.click(await screen.findByRole("menuitem", { name: item }));
    await waitFor(() => expect(trigger().hasAttribute("disabled")).toBe(false));
  };
  return { user, open, choose, trigger };
}

describe("WalletActionsMenu", () => {
  it("offers no test funds on the Organization's production project", async () => {
    setDashboardUrl(`/dashboard/${PRODUCTION_PROJECT.id}/wallets`, {});
    const { open } = renderMenu();

    await open();

    expect(await screen.findByRole("menuitem", { name: "Prove ownership" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /test funds|devnet/i })).toBeNull();
  });

  it("offers no test funds for a restricted wallet, as the wallet page does not", async () => {
    const { open } = renderMenu(NO_BALANCES, { isRuntimeExecutionAllowed: false });

    await open();

    expect(await screen.findByRole("menuitem", { name: "Prove ownership" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /test funds/i })).toBeNull();
  });

  it("shows a member the test funds item disabled, as admin only", async () => {
    const { open } = renderMenu(NO_BALANCES, { role: "member" });

    await open();

    const item = await screen.findByRole("menuitem", { name: "Get test funds (admin only)" });
    expect(item.getAttribute("aria-disabled")).toBe("true");
  });

  // The action itself carries no Idempotency-Key; the menu must not hold the first answer either.
  it("runs the signer check again after a failed press", async () => {
    const check = vi
      .spyOn(custodyActions, "checkWalletSignerMemoAction")
      .mockResolvedValueOnce({ status: "error", message: "signer unreachable" })
      .mockResolvedValueOnce({ status: "success", walletId: "wallet_1", signature: "sig" });
    const { choose } = renderMenu();

    await choose("Prove ownership");
    await choose("Prove ownership");

    expect(check.mock.calls).toEqual([["wallet_1"], ["wallet_1"]]);
  });

  it("opens the wallet page's Get test funds dialog for this wallet, requesting nothing until asked", async () => {
    const faucet = vi.spyOn(custodyActions, "requestDevnetFaucetAction");
    const { choose } = renderMenu();

    await choose("Get test funds");

    const dialog = await screen.findByRole("dialog", { name: "Get test funds" });
    for (const symbol of ["SOL", "USDC", "EURC"]) {
      expect(within(dialog).getByRole("button", { name: `Request ${symbol}` })).toBeTruthy();
    }
    expect(within(dialog).getByText(syntheticWalletAddress(1))).toBeTruthy();
    // The closing menu must not pull focus back to its trigger from under the dialog.
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(dialog).getByRole("heading", { name: "Get test funds" })
      )
    );
    expect(faucet).not.toHaveBeenCalled();
  });

  it("re-reads the cards' and the wallet page's balances once the dialog's SOL request lands", async () => {
    const faucet = vi.spyOn(custodyActions, "requestDevnetFaucetAction").mockResolvedValue({
      status: "success",
      asset: "sol",
      walletId: "wallet_1",
      signature: "sig_airdrop",
      amountSol: 1,
      confirmed: true,
    });
    const card = vi.fn(async () => ({}));
    const page = vi.fn(async () => ({}));
    const { user, choose } = renderMenu({ card, page });
    await waitFor(() => expect(card).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(page).toHaveBeenCalledTimes(1));

    await choose("Get test funds");
    const dialog = await screen.findByRole("dialog", { name: "Get test funds" });
    await user.click(within(dialog).getByRole("button", { name: "Request SOL" }));

    expect(await within(dialog).findByText("Received")).toBeTruthy();
    expect(faucet.mock.calls).toEqual([["wallet_1", "sol"]]);
    await waitFor(() => expect(card).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(page).toHaveBeenCalledTimes(2));
  });

  it("hands focus back to the menu's trigger when the dialog closes", async () => {
    const { user, choose, trigger } = renderMenu();

    await choose("Get test funds");
    const dialog = await screen.findByRole("dialog", { name: "Get test funds" });
    await user.click(within(dialog).getByRole("button", { name: "Done" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger()));
  });

  // The overview mounts the same wallet's menu twice; the hidden layout's copy comes first.
  it("hands focus back to its own trigger when another menu for the wallet comes first", async () => {
    render(
      <>
        <WalletActionsMenu
          walletAddress={syntheticWalletAddress(1)}
          walletId="wallet_1"
          walletLabel="Ops"
          isRuntimeExecutionAllowed
        />
        <WalletActionsMenu
          walletAddress={syntheticWalletAddress(1)}
          walletId="wallet_1"
          walletLabel="Ops"
          isRuntimeExecutionAllowed
        />
      </>,
      { wrapper: walletsWorkspace("admin") }
    );
    const user = userEvent.setup();
    const secondTrigger = () => {
      const trigger = screen.getAllByRole("button", { name: "Wallet actions for Ops" })[1];
      if (!trigger) throw new Error("The second menu's trigger is missing");
      return trigger;
    };
    await waitFor(() => expect(secondTrigger().hasAttribute("disabled")).toBe(false));

    await user.click(secondTrigger());
    await user.click(await screen.findByRole("menuitem", { name: "Get test funds" }));
    const dialog = await screen.findByRole("dialog", { name: "Get test funds" });
    await user.click(within(dialog).getByRole("button", { name: "Done" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(secondTrigger()));
  });
});

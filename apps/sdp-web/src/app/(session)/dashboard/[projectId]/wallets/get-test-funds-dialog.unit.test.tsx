// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stubClerkSession } from "@/test/clerk";
import { resetDashboardNavigation } from "@/test/dashboard-navigation";
import { syntheticWalletAddress, walletsWorkspace } from "@/test/wallets";
import * as custodyActions from "./actions";
import { GetTestFundsDialog } from "./get-test-funds-dialog";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

beforeEach(() => {
  resetDashboardNavigation();
  stubClerkSession();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderDialog() {
  render(
    <GetTestFundsDialog
      isOpen
      onClose={() => {}}
      walletId="wallet_1"
      walletAddress={syntheticWalletAddress(1)}
    />,
    { wrapper: walletsWorkspace("admin") }
  );
  return userEvent.setup();
}

function row(symbol: string): HTMLElement {
  const item = screen.getByText(symbol, { selector: "span" }).closest("li");
  if (!item) throw new Error(`No row for ${symbol}`);
  return item;
}

describe("GetTestFundsDialog", () => {
  it("asks Circle for USDC through the API and marks the row requested", async () => {
    const drip = vi
      .spyOn(custodyActions, "requestDevnetStablecoinFaucetAction")
      .mockResolvedValue({ status: "success", asset: "usdc" });
    vi.spyOn(toast, "success").mockReturnValue("toast");
    const user = renderDialog();

    await user.click(within(row("USDC")).getByRole("button", { name: /^Request USDC/ }));

    expect(drip.mock.calls).toEqual([["wallet_1", "usdc"]]);
    expect(await within(row("USDC")).findByText("Requested")).toBeTruthy();
    // The other rows stay requestable.
    expect(within(row("EURC")).getByRole("button", { name: /^Request EURC/ })).toBeTruthy();
  });

  it("airdrops SOL through the existing action and marks the row received", async () => {
    const airdrop = vi.spyOn(custodyActions, "requestDevnetSolanaFaucetAction").mockResolvedValue({
      status: "success",
      walletId: "wallet_1",
      signature: "sig_airdrop",
      amountSol: 1,
    });
    const user = renderDialog();

    await user.click(within(row("SOL")).getByRole("button", { name: /^Request SOL/ }));

    expect(airdrop.mock.calls).toEqual([["wallet_1"]]);
    expect(await within(row("SOL")).findByText("Received")).toBeTruthy();
  });

  it("reports a refusal and leaves the row requestable", async () => {
    vi.spyOn(custodyActions, "requestDevnetStablecoinFaucetAction").mockResolvedValue({
      status: "error",
      message: "Circle's faucet sends each token to a wallet once every 2 hours. Try again later.",
    });
    const toastError = vi.spyOn(toast, "error").mockReturnValue("toast");
    const user = renderDialog();

    await user.click(within(row("EURC")).getByRole("button", { name: /^Request EURC/ }));

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        "Devnet faucet failed.",
        expect.objectContaining({ description: expect.stringContaining("every 2 hours") })
      )
    );
    expect(within(row("EURC")).getByRole("button", { name: /^Request EURC/ })).toBeTruthy();
  });

  it("links the Paxos stablecoins to Paxos's faucet", () => {
    renderDialog();

    for (const symbol of ["PYUSD", "USDG"]) {
      expect(
        within(row(symbol)).getByRole("link", { name: `Open faucet ${symbol}` }).getAttribute("href")
      ).toBe("https://faucet.paxos.com");
    }
  });
});

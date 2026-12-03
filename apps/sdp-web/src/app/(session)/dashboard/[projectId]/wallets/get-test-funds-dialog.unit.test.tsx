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
      message: "The token's faucet has sent this wallet its limit for now. Try again later.",
      unavailable: false,
    });
    const toastError = vi.spyOn(toast, "error").mockReturnValue("toast");
    const user = renderDialog();

    await user.click(within(row("EURC")).getByRole("button", { name: /^Request EURC/ }));

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        "Devnet faucet failed.",
        expect.objectContaining({ description: expect.stringContaining("its limit for now") })
      )
    );
    expect(within(row("EURC")).getByRole("button", { name: /^Request EURC/ })).toBeTruthy();
  });

  it.each([
    ["PYUSD", "pyusd"],
    ["USDG", "usdg"],
  ] as const)("requests %s from Paxos through the API", async (symbol, asset) => {
    const drip = vi
      .spyOn(custodyActions, "requestDevnetStablecoinFaucetAction")
      .mockResolvedValue({ status: "success", asset });
    vi.spyOn(toast, "success").mockReturnValue("toast");
    const user = renderDialog();

    await user.click(
      within(row(symbol)).getByRole("button", { name: new RegExp(`^Request ${symbol}`) })
    );

    expect(drip.mock.calls).toEqual([["wallet_1", asset]]);
    expect(await within(row(symbol)).findByText("Requested")).toBeTruthy();
  });

  it("turns a Circle row into a link to Circle's faucet when its API is closed to SDP", async () => {
    vi.spyOn(custodyActions, "requestDevnetStablecoinFaucetAction").mockResolvedValue({
      status: "error",
      message: "Circle's faucet API is not available on this deployment.",
      unavailable: true,
    });
    const toastError = vi.spyOn(toast, "error").mockReturnValue("toast");
    const user = renderDialog();

    await user.click(within(row("USDC")).getByRole("button", { name: /^Request USDC/ }));

    const link = await within(row("USDC")).findByRole("link", { name: "Open faucet USDC" });
    expect(link.getAttribute("href")).toBe("https://faucet.circle.com");
    expect(toastError).not.toHaveBeenCalled();
    // EURC asks for itself; one refusal does not close the other row.
    expect(within(row("EURC")).getByRole("button", { name: /^Request EURC/ })).toBeTruthy();
  });
});

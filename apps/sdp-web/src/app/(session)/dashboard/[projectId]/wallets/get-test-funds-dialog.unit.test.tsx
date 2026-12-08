// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stubClerkSession } from "@/test/clerk";
import { dashboardRouter, resetDashboardNavigation } from "@/test/dashboard-navigation";
import { syntheticWalletAddress, walletsWorkspace } from "@/test/wallets";
import * as custodyActions from "./actions";
import { GetTestFundsDialog } from "./get-test-funds-dialog";
import { BALANCE_WATCH_DELAYS_MS } from "./test-funds-balance-watch";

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

function renderDialog(onClose: () => void = () => {}) {
  render(
    <GetTestFundsDialog
      isOpen
      onClose={onClose}
      walletId="wallet_1"
      walletAddress={syntheticWalletAddress(1)}
    />,
    { wrapper: walletsWorkspace("admin") }
  );
  return userEvent.setup();
}

/** The dialog behind its trigger button, as the wallet page renders it. */
function TriggeredDialog() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" data-test-funds-trigger="wallet_1" onClick={() => setOpen(true)}>
        Get test funds
      </button>
      <GetTestFundsDialog
        isOpen={open}
        onClose={() => setOpen(false)}
        walletId="wallet_1"
        walletAddress={syntheticWalletAddress(1)}
      />
    </>
  );
}

function row(symbol: string): HTMLElement {
  const item = screen.getByText(symbol, { selector: "span" }).closest("li");
  if (!item) throw new Error(`No row for ${symbol}`);
  return item;
}

describe("GetTestFundsDialog", () => {
  it("links Circle's tokens to Circle's faucet up front when SDP cannot request them", async () => {
    vi.spyOn(custodyActions, "readDevnetFaucetAssetsAction").mockResolvedValue([
      "sol",
      "pyusd",
      "usdg",
    ]);
    const drip = vi.spyOn(custodyActions, "requestDevnetFaucetAction");
    renderDialog();

    for (const symbol of ["USDC", "EURC"]) {
      const link = await within(row(symbol)).findByRole("link", {
        name: `Open the ${symbol} faucet`,
      });
      expect(link.getAttribute("href")).toBe("https://faucet.circle.com");
      expect(within(row(symbol)).queryByRole("button", { name: /^Request/ })).toBeNull();
      expect(within(row(symbol)).getByText("From Circle · request on its site")).toBeTruthy();
    }
    expect(within(row("PYUSD")).getByRole("button", { name: /^Request PYUSD/ })).toBeTruthy();
    expect(drip).not.toHaveBeenCalled();
  });

  it("keeps every Request button when the faucet's assets cannot be read", async () => {
    const read = vi.spyOn(custodyActions, "readDevnetFaucetAssetsAction").mockResolvedValue(null);
    renderDialog();

    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(within(row("USDC")).getByRole("button", { name: /^Request USDC/ })).toBeTruthy();
  });

  it("asks Circle for USDC through the API and marks the row requested", async () => {
    const drip = vi
      .spyOn(custodyActions, "requestDevnetFaucetAction")
      .mockResolvedValue({ status: "success", asset: "usdc" });
    const user = renderDialog();

    await user.click(within(row("USDC")).getByRole("button", { name: /^Request USDC/ }));

    expect(drip.mock.calls).toEqual([["wallet_1", "usdc"]]);
    expect(await within(row("USDC")).findByText("Requested")).toBeTruthy();
    // The other rows stay requestable.
    expect(within(row("EURC")).getByRole("button", { name: /^Request EURC/ })).toBeTruthy();
  });

  it("airdrops SOL through the faucet action and marks the row received", async () => {
    const airdrop = vi.spyOn(custodyActions, "requestDevnetFaucetAction").mockResolvedValue({
      status: "success",
      asset: "sol",
      walletId: "wallet_1",
      signature: "sig_airdrop",
      amountSol: 1,
      confirmed: true,
    });
    const user = renderDialog();

    await user.click(within(row("SOL")).getByRole("button", { name: /^Request SOL/ }));

    expect(airdrop.mock.calls).toEqual([["wallet_1", "sol"]]);
    expect(await within(row("SOL")).findByText("Received")).toBeTruthy();
  });

  it("marks SOL requested, not received, when the airdrop outlived the API's wait", async () => {
    vi.spyOn(custodyActions, "requestDevnetFaucetAction").mockResolvedValue({
      status: "success",
      asset: "sol",
      walletId: "wallet_1",
      signature: "sig_airdrop",
      amountSol: 1,
      confirmed: false,
    });
    const user = renderDialog();

    await user.click(within(row("SOL")).getByRole("button", { name: /^Request SOL/ }));

    expect(await within(row("SOL")).findByText("Requested")).toBeTruthy();
    expect(within(row("SOL")).queryByText("Received")).toBeNull();
  });

  it("shows an unconfirmed row, with no second request, when the server action's answer is lost", async () => {
    vi.spyOn(custodyActions, "requestDevnetFaucetAction").mockRejectedValue(
      new TypeError("Failed to fetch")
    );
    const user = renderDialog();

    await user.click(within(row("USDG")).getByRole("button", { name: /^Request USDG/ }));

    expect(await within(row("USDG")).findByText("Unconfirmed")).toBeTruthy();
    expect(within(row("USDG")).getByText(/may still arrive\. Watching the balance\./)).toBeTruthy();
    // The faucet may have sent already: neither a Request button nor the faucet's site.
    expect(within(row("USDG")).queryByRole("button", { name: /^Request/ })).toBeNull();
    expect(within(row("USDG")).queryByRole("link")).toBeNull();
    // Nothing is left pending, so Done closes the dialog.
    expect(screen.getByRole("button", { name: "Done" }).hasAttribute("disabled")).toBe(false);
  });

  it("resets the rows on close, so reopening can request again", async () => {
    vi.spyOn(custodyActions, "requestDevnetFaucetAction").mockResolvedValue({
      status: "success",
      asset: "usdc",
    });
    const onClose = vi.fn();
    const user = renderDialog(onClose);

    await user.click(within(row("USDC")).getByRole("button", { name: /^Request USDC/ }));
    await within(row("USDC")).findByText("Requested");
    await user.click(screen.getByRole("button", { name: "Done" }));

    expect(onClose).toHaveBeenCalledOnce();
    expect(within(row("USDC")).getByRole("button", { name: /^Request USDC/ })).toBeTruthy();
  });

  it("re-reads the page's balances on a bounded schedule after a drip", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.spyOn(custodyActions, "requestDevnetFaucetAction").mockResolvedValue({
        status: "success",
        asset: "pyusd",
      });
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(
        <GetTestFundsDialog
          isOpen
          onClose={() => {}}
          walletId="wallet_1"
          walletAddress={syntheticWalletAddress(1)}
        />,
        { wrapper: walletsWorkspace("admin") }
      );

      await user.click(within(row("PYUSD")).getByRole("button", { name: /^Request PYUSD/ }));
      await within(row("PYUSD")).findByText("Requested");
      dashboardRouter.refresh.mockClear();

      await vi.advanceTimersByTimeAsync(BALANCE_WATCH_DELAYS_MS[3]);
      expect(dashboardRouter.refresh).toHaveBeenCalledTimes(BALANCE_WATCH_DELAYS_MS.length);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(dashboardRouter.refresh).toHaveBeenCalledTimes(BALANCE_WATCH_DELAYS_MS.length);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [
      "USDC",
      "https://faucet.circle.com",
      "Circle's faucet API is not available on this deployment.",
    ],
    ["PYUSD", "https://faucet.paxos.com", "The token's faucet refused the request."],
  ] as const)(
    "turns a refused %s request into a link to its own faucet, with the reason",
    async (symbol, site, message) => {
      vi.spyOn(custodyActions, "requestDevnetFaucetAction").mockResolvedValue({
        status: "error",
        message,
        retryLater: false,
      });
      const user = renderDialog();

      await user.click(
        within(row(symbol)).getByRole("button", { name: new RegExp(`^Request ${symbol}`) })
      );

      const link = await within(row(symbol)).findByRole("link", {
        name: `Open the ${symbol} faucet`,
      });
      expect(link.getAttribute("href")).toBe(site);
      expect(
        within(row(symbol)).getByText(new RegExp(message.replace(/[.()]/g, "\\$&")))
      ).toBeTruthy();
      // One refusal leaves the other rows requestable.
      expect(within(row("SOL")).getByRole("button", { name: /^Request SOL/ })).toBeTruthy();
    }
  );

  it.each([
    ["a limit", "Too many requests for now. Try again later."],
    [
      "a timeout",
      "The token's faucet did not answer in time. The tokens may still arrive, so check the balance before trying again.",
    ],
  ])("says to try later, with no faucet link, after %s", async (_case, message) => {
    vi.spyOn(custodyActions, "requestDevnetFaucetAction").mockResolvedValue({
      status: "error",
      message,
      retryLater: true,
    });
    const user = renderDialog();

    await user.click(within(row("EURC")).getByRole("button", { name: /^Request EURC/ }));

    expect(await within(row("EURC")).findByText("Try later")).toBeTruthy();
    expect(within(row("EURC")).getByText(message)).toBeTruthy();
    expect(within(row("EURC")).queryByText(/faucet’s site/)).toBeNull();
    expect(within(row("EURC")).queryByRole("link")).toBeNull();
  });

  it("sends a refused SOL airdrop to Solana's faucet", async () => {
    vi.spyOn(custodyActions, "requestDevnetFaucetAction").mockResolvedValue({
      status: "error",
      message: "The devnet faucet refused the airdrop.",
      retryLater: false,
    });
    const user = renderDialog();

    await user.click(within(row("SOL")).getByRole("button", { name: /^Request SOL/ }));

    const link = await within(row("SOL")).findByRole("link", { name: "Open the SOL faucet" });
    expect(link.getAttribute("href")).toBe("https://faucet.solana.com");
  });

  it("moves focus into the dialog, keeps Tab inside, and returns it to the trigger on close", async () => {
    const user = userEvent.setup();
    render(<TriggeredDialog />, { wrapper: walletsWorkspace("admin") });
    const trigger = screen.getByRole("button", { name: "Get test funds" });

    trigger.focus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    for (let i = 0; i < 12; i++) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }

    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});

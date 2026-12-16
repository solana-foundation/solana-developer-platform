// @vitest-environment jsdom

import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import { wellKnownMint } from "@sdp/types/well-known-tokens";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import * as earnReceiptTokens from "@/lib/earn-receipt-tokens";

vi.mock("next/navigation", () => import("@/test/next-navigation"));
// The request's project and environment: the ambient input every dashboard surface reads.
vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useDashboardWorkspace: () => ({ sdpEnvironment: "sandbox", selectedProjectId: "prj_test" }),
  // Earn off: the token marks look up no receipt tokens, so this list reads nothing of Earn's.
  useOptionalDashboardWorkspace: () => ({
    sdpEnvironment: "sandbox",
    selectedProjectId: "prj_test",
    flags: { markets: false, earn: false },
  }),
}));

const { HoldingsWorkspace } = await import("./holdings-workspace");

function balance(index: number): CustodyWalletTokenBalance {
  return {
    token: `TK${index}`,
    mint: `mint-${index}`,
    amount: "1",
    uiAmount: "1.239",
    decimals: 6,
    usdValue: 100 - index,
  };
}

function renderHoldings(balances: CustodyWalletTokenBalance[], walletsUnavailable = false) {
  return render(
    <I18nProvider locale="en" messages={getMessages("en")}>
      <HoldingsWorkspace
        balances={balances}
        wallets={[]}
        walletsUnavailable={walletsUnavailable}
        issuedMints={[]}
      />
    </I18nProvider>
  );
}

function rowTokens(): string[] {
  return [...document.querySelectorAll<HTMLElement>("[data-holdings-row] a")].map(
    (link) => link.textContent ?? ""
  );
}

beforeEach(() => {
  vi.spyOn(earnReceiptTokens, "useEarnReceiptTokens").mockReturnValue(new Map());
  vi.spyOn(earnReceiptTokens, "useEarnReceiptDepositMints").mockReturnValue(new Map());
  vi.spyOn(earnReceiptTokens, "useProjectEarnHoldings").mockReturnValue(new Map());
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("HoldingsWorkspace", () => {
  it("pages a long list and keeps the count to every holding", () => {
    renderHoldings(Array.from({ length: 23 }, (_, index) => balance(index)));

    expect(screen.getByText("23 tokens")).toBeTruthy();
    expect(rowTokens()).toHaveLength(20);
    expect(screen.getByText("1–20 of 23 tokens")).toBeTruthy();
    expect(screen.getAllByText("1.23 TK0").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "Next page" }));

    expect(rowTokens().map((text) => text.slice(0, 4))).toEqual(["TK20", "TK21", "TK22"]);
    expect(screen.getByText("21–23 of 23 tokens")).toBeTruthy();
  });

  it("shows no pager while every holding fits one page", () => {
    renderHoldings([balance(0), balance(1)]);

    expect(screen.getByText("2 tokens")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Next page" })).toBeNull();
  });

  it("values an Earn receipt token as the Overview does", () => {
    const usdc = wellKnownMint("USDC", "mainnet-beta") ?? "";
    vi.spyOn(earnReceiptTokens, "useProjectEarnHoldings").mockReturnValue(
      new Map([
        ["mint-receipt", { label: "Vault", tokenMint: usdc, shares: "4.77", tokenValue: "5.02" }],
      ])
    );
    renderHoldings([
      {
        token: "USDC",
        mint: usdc,
        amount: "15000000",
        uiAmount: "15",
        decimals: 6,
        usdPrice: 1,
        usdValue: 15,
      },
      { token: "ROC", mint: "mint-receipt", amount: "4770000", uiAmount: "4.77", decimals: 6 },
    ]);

    expect(screen.queryByText("Not priced")).toBeNull();
    expect(screen.getAllByText("$5.02").length).toBeGreaterThan(0);
    expect(screen.getByText("25%")).toBeTruthy();
  });

  it("says why a holding reads unpriced when the wallet read failed", () => {
    const unpriced = { ...balance(1), usdValue: undefined };
    renderHoldings([balance(0), unpriced], true);

    expect(screen.getByText(/Wallets could not be read/)).toBeTruthy();
    cleanup();

    renderHoldings([balance(0), balance(1)], true);
    expect(screen.queryByText(/Wallets could not be read/)).toBeNull();
  });

  it("says so when nothing is held", () => {
    renderHoldings([]);

    expect(screen.getByText("This organization holds no tokens yet.")).toBeTruthy();
  });
});

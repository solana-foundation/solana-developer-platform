// @vitest-environment jsdom

import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { HoldingsWorkspace } from "./holdings-workspace";

vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/lib/earn-receipt-tokens", () => ({
  useEarnReceiptTokens: () => new Map<string, string>(),
  withReceiptTokenNames: (symbols: Record<string, string>) => symbols,
}));
vi.mock("@/components/token-mark", () => ({ TokenMark: () => null }));
vi.mock("@/components/unknown-mint-badge", () => ({ UnknownMintBadge: () => null }));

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

function renderHoldings(ui: ReactNode) {
  return render(
    <I18nProvider locale="en" messages={getMessages("en")}>
      {ui}
    </I18nProvider>
  );
}

afterEach(() => {
  cleanup();
});

describe("HoldingsWorkspace", () => {
  it("pages a long list and keeps the count to every holding", () => {
    renderHoldings(
      <HoldingsWorkspace
        balances={Array.from({ length: 23 }, (_, index) => balance(index))}
        issuedMints={[]}
      />
    );

    expect(screen.getByText("23 tokens")).toBeTruthy();
    expect(document.querySelectorAll("[data-holdings-row]")).toHaveLength(20);
    expect(screen.getByText("1–20 of 23 tokens")).toBeTruthy();
    expect(screen.getAllByText("1.23 TK0").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "Next page" }));

    const rows = document.querySelectorAll<HTMLElement>("[data-holdings-row]");
    expect(rows).toHaveLength(3);
    expect(within(rows[0] as HTMLElement).getByRole("link").textContent).toContain("TK20");
    expect(screen.getByText("21–23 of 23 tokens")).toBeTruthy();
  });

  it("shows no pager while every holding fits one page", () => {
    renderHoldings(<HoldingsWorkspace balances={[balance(0), balance(1)]} issuedMints={[]} />);

    expect(screen.getByText("2 tokens")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Next page" })).toBeNull();
  });

  it("says so when nothing is held", () => {
    renderHoldings(<HoldingsWorkspace balances={[]} issuedMints={[]} />);

    expect(screen.getByText("This organization holds no tokens yet.")).toBeTruthy();
  });
});

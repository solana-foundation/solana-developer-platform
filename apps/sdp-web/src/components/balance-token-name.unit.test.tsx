// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as earnReceiptTokens from "@/lib/earn-receipt-tokens";
import { BalanceTokenName } from "./balance-token-name";

const RECEIPT_MINT = "Rcpt1TokenMint11111111111111111111111111111";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("BalanceTokenName", () => {
  it("names a receipt token by its strategy, whole", () => {
    vi.spyOn(earnReceiptTokens, "useEarnReceiptTokens").mockReturnValue(
      new Map([[RECEIPT_MINT, "Kamino Prime USDC Vault"]])
    );
    render(<BalanceTokenName mint={RECEIPT_MINT} name="kpUSDC" named={false} />);
    expect(screen.getByText("Kamino Prime USDC Vault")).toBeTruthy();
  });

  it("keeps an authoritative name even when the mint is a receipt token", () => {
    vi.spyOn(earnReceiptTokens, "useEarnReceiptTokens").mockReturnValue(
      new Map([[RECEIPT_MINT, "Kamino Prime USDC Vault"]])
    );
    render(<BalanceTokenName mint={RECEIPT_MINT} name="ACME" named />);
    expect(screen.getByText("ACME")).toBeTruthy();
  });

  it("shortens a mint address standing in for a name", () => {
    vi.spyOn(earnReceiptTokens, "useEarnReceiptTokens").mockReturnValue(new Map());
    render(<BalanceTokenName mint={RECEIPT_MINT} name={RECEIPT_MINT} named={false} />);
    expect(screen.getByText("Rcpt1T…1111")).toBeTruthy();
  });
});

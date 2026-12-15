import { describe, expect, it } from "vitest";
import { formatListTokenAmount, formatTokenAmountAt } from "./token-amount-format";

describe("formatListTokenAmount", () => {
  it("cuts to two places with grouping, never rounding up", () => {
    expect(formatListTokenAmount("159.648567", "en-US", "USDC")).toBe("159.64 USDC");
    expect(formatListTokenAmount("12.357134", "en-US", "shares")).toBe("12.35 shares");
    expect(formatListTokenAmount("1250", "en-US", "USDC")).toBe("1,250.00 USDC");
    expect(formatListTokenAmount("0.999999", "en-US")).toBe("0.99");
  });

  it("reads dust as under a hundredth, never as nothing", () => {
    expect(formatListTokenAmount("0.004", "en-US", "SOL")).toBe("<0.01 SOL");
    expect(formatListTokenAmount("0", "en-US", "SOL")).toBe("0.00 SOL");
  });

  it("keeps a leading sign and every whole digit", () => {
    expect(formatListTokenAmount("-18.4", "en-US", "SOL")).toBe("-18.40 SOL");
    expect(formatListTokenAmount("+3", "en-US")).toBe("+3.00");
    expect(formatListTokenAmount("123456789012345678901.5", "en-US")).toBe(
      "123,456,789,012,345,678,901.50"
    );
  });

  it("follows the viewer's locale", () => {
    expect(formatListTokenAmount("1234.5678", "de-DE", "USDC")).toBe("1.234,56 USDC");
  });

  it("passes input that is not a decimal through, and marks a missing one", () => {
    expect(formatListTokenAmount("n/a", "en-US", "USDC")).toBe("n/a USDC");
    expect(formatListTokenAmount(undefined, "en-US", "USDC")).toBe("— USDC");
    expect(formatListTokenAmount("", "en-US")).toBe("—");
  });
});

describe("formatTokenAmountAt", () => {
  it("keeps six places for a position's detail", () => {
    expect(formatTokenAmountAt("1.9999999", "en-US", "USDC", 6)).toBe("1.999999 USDC");
    expect(formatTokenAmountAt("0.0000001", "en-US", undefined, 6)).toBe("<0.000001");
    expect(formatTokenAmountAt("-1", "en-US", undefined, 6)).toBe("—");
  });
});

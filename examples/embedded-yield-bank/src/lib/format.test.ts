import { describe, expect, it } from "vitest";
import {
  formatAmount,
  formatExactDecimal,
  formatExactShares,
  formatQueueTerms,
  formatSavingsReturn,
  formatTokenAmount,
  roundsToZero,
} from "./format";

describe("Northstar money formatting", () => {
  it("never signs a figure that renders as zero", () => {
    // Veda's share rounding leaves earnings like -0.000002 on a fresh deposit.
    expect(formatAmount("-0.000002", "USDC", { signed: true })).toBe("$0.00");
    expect(formatAmount("0.000002", "USDC", { signed: true })).toBe("$0.00");
    expect(formatAmount("-0", "USDC")).toBe("$0.00");
  });

  it("keeps the sign on figures that render", () => {
    expect(formatAmount("-1.5", "USDC")).toBe("-$1.50");
    expect(formatAmount("0.0003", "USDC", { signed: true })).toBe("+$0.0003");
    expect(formatAmount("-0.0003", "PYUSD")).toBe("-$0.0003");
    expect(formatAmount("2", "SOL", { signed: true })).toBe("+2.00 SOL");
  });

  it("knows which figures render as zero", () => {
    expect(roundsToZero("0")).toBe(true);
    expect(roundsToZero("-0.000002")).toBe(true);
    expect(roundsToZero("0.00005")).toBe(false);
    expect(roundsToZero("-0.01")).toBe(false);
    expect(roundsToZero("not a number")).toBe(false);
  });
  it("reads a typed amount back digit for digit", () => {
    expect(formatExactDecimal("1.5")).toBe("1.50");
    expect(formatExactDecimal("0.123456")).toBe("0.123456");
    expect(formatExactDecimal("1234567.1")).toBe("1,234,567.10");
    expect(formatExactDecimal("007")).toBe("7.00");
  });
  it("never rounds a token amount or an enforced share count", () => {
    const usdc = { mint: "usdc", symbol: "USDC" };
    expect(formatTokenAmount({ mint: "usdc", value: "9.995" }, usdc)).toBe(
      "$9.995"
    );
    expect(formatTokenAmount({ mint: "usdc", value: "1.5" }, usdc)).toBe(
      "$1.50"
    );
    expect(formatExactShares("1.43185")).toBe("1.43185 shares");
    expect(formatExactShares("0.00001")).toBe("0.00001 shares");
    expect(formatExactShares("12345")).toBe("12,345 shares");
    expect(formatExactShares("1")).toBe("1 share");
  });
});

describe("a queued withdrawal's terms", () => {
  it("reads the window in days, or in hours under a day", () => {
    expect(formatQueueTerms(25, 259_200)).toBe(
      "A solver takes a 0.25% discount and has 3 days to fill it."
    );
    expect(formatQueueTerms(100, 3_600)).toBe(
      "A solver takes a 1% discount and has 1 hour to fill it."
    );
  });
});

describe("formatSavingsReturn", () => {
  it.each([
    ["-0.000002", "<$0.01 loss"],
    ["-0.05", "$0.05 loss"],
    ["0", "Nothing earned yet"],
    ["0.000002", "<$0.01 earned"],
    ["0.05", "$0.05 earned"],
  ])("labels the net result %s", (value, detail) => {
    expect(formatSavingsReturn(value, "USDC").detail).toBe(detail);
  });
});

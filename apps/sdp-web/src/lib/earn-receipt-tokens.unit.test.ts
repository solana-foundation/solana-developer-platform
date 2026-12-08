import { describe, expect, it } from "vitest";
import {
  receiptHoldingsFromPositions,
  receiptHoldingValue,
  receiptTokensFromStrategies,
  withReceiptTokenNames,
} from "./earn-receipt-tokens";

const strategy = (name: string, shareMint?: string) => ({ name, shareMint });

describe("receiptTokensFromStrategies", () => {
  it("maps each strategy's share mint to its name, first name winning", () => {
    const tokens = receiptTokensFromStrategies([
      strategy("Steakhouse USDC", "MintA"),
      strategy("No receipt"),
      strategy("PRIME", "MintB"),
      strategy("Duplicate", "MintA"),
    ]);
    expect([...tokens]).toEqual([
      ["MintA", "Steakhouse USDC"],
      ["MintB", "PRIME"],
    ]);
  });
});

describe("withReceiptTokenNames", () => {
  it("names a receipt token from the catalogue over its self-reported symbol", () => {
    expect(
      withReceiptTokenNames(
        { MintA: "USDC", MintC: "PYUSD" },
        new Map([["MintA", "Steakhouse USDC"]])
      )
    ).toEqual({ MintA: "Steakhouse USDC", MintC: "PYUSD" });
  });
});

function holding(shareMint: string, shares?: string, tokenValue?: string) {
  const position: {
    label: string;
    shareMint: string;
    tokenMint: string;
    shares?: string;
    tokenValue?: string;
  } = {
    label: "Steakhouse USDC",
    shareMint,
    tokenMint: "UsdcMint",
  };
  if (shares !== undefined) position.shares = shares;
  if (tokenValue !== undefined) position.tokenValue = tokenValue;
  return position;
}

describe("receiptHoldingsFromPositions", () => {
  it("keys each holding by its share mint", () => {
    expect([...receiptHoldingsFromPositions([holding("MintA", "15", "15.02")])]).toEqual([
      [
        "MintA",
        { label: "Steakhouse USDC", tokenMint: "UsdcMint", shares: "15", tokenValue: "15.02" },
      ],
    ]);
  });

  it("keeps the name but no figures for a mint held in two positions", () => {
    const holdings = receiptHoldingsFromPositions([
      holding("MintA", "10", "10.01"),
      holding("MintA", "5", "5.01"),
    ]);
    expect(holdings.get("MintA")).toEqual({ label: "Steakhouse USDC", tokenMint: "UsdcMint" });
  });
});

describe("receiptHoldingValue", () => {
  const [[, held]] = [...receiptHoldingsFromPositions([holding("MintA", "15", "15.02")])];

  it("values a balance that matches the position's shares", () => {
    expect(receiptHoldingValue(held, "15.000000")).toBe("15.02");
  });

  it("states no value for a balance the position does not count", () => {
    expect(receiptHoldingValue(held, "14")).toBeUndefined();
  });

  it("states no value when the provider read failed or the figure is malformed", () => {
    expect(receiptHoldingValue(undefined, "15")).toBeUndefined();
    const [[, unread]] = [...receiptHoldingsFromPositions([holding("MintA", "15")])];
    expect(receiptHoldingValue(unread, "15")).toBeUndefined();
    const [[, malformed]] = [...receiptHoldingsFromPositions([holding("MintA", "15", "n/a")])];
    expect(receiptHoldingValue(malformed, "15")).toBeUndefined();
  });
});

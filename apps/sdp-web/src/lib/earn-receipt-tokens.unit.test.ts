import { describe, expect, it } from "vitest";
import { receiptTokensFromStrategies, withReceiptTokenNames } from "./earn-receipt-tokens";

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

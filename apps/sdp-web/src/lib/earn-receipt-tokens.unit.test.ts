import { describe, expect, it } from "vitest";
import { receiptTokensFromDiscovery, withReceiptTokenNames } from "./earn-receipt-tokens";

const strategy = (name: string, shareMint?: string) => ({ name, shareMint });

describe("receiptTokensFromDiscovery", () => {
  it("maps each strategy's share mint to its name across pages, first name winning", () => {
    const tokens = receiptTokensFromDiscovery([
      { strategies: [strategy("Steakhouse USDC", "MintA"), strategy("No receipt")] },
      { strategies: [strategy("PRIME", "MintB"), strategy("Duplicate", "MintA")] },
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

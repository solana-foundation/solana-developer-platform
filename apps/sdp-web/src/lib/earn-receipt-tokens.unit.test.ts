import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { describe, expect, it } from "vitest";
import {
  receiptHoldingsFromPositions,
  receiptHoldingValue,
  receiptTokensFromStrategies,
  withReceiptHoldingValues,
  withReceiptTokenNames,
  withWalletReceiptTokenNames,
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

describe("withReceiptHoldingValues", () => {
  const usdc = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
  const shares = (uiAmount: string) => ({
    token: "MintA",
    mint: "MintA",
    amount: uiAmount,
    uiAmount,
    decimals: 6,
  });
  const holdingIn = (tokenMint: string) =>
    new Map([
      ["MintA", { label: "Steakhouse USDC", tokenMint, shares: "15", tokenValue: "15.02" }],
    ]);

  it("values a receipt token at its USD-stable deposit value", () => {
    expect(withReceiptHoldingValues([shares("15")], holdingIn(usdc))[0]?.usdValue).toBe(15.02);
  });

  it("leaves a receipt token out when the shares do not match", () => {
    expect(withReceiptHoldingValues([shares("14")], holdingIn(usdc))[0]?.usdValue).toBeUndefined();
  });

  it("leaves a receipt token out when its deposit token is not a USD stablecoin", () => {
    expect(
      withReceiptHoldingValues([shares("15")], holdingIn("NotAStablecoin"))[0]?.usdValue
    ).toBeUndefined();
  });

  // 100 USDC at $0.90 plus shares worth 100 USDC is $180, not $190.
  it("values a receipt token at the deposit token's quoted price", () => {
    const usdcRow = {
      token: "USDC",
      mint: usdc,
      amount: "100000000",
      uiAmount: "100",
      decimals: 6,
      usdPrice: 0.9,
      usdValue: 90,
    };
    const valued = withReceiptHoldingValues([usdcRow, shares("15")], holdingIn(usdc));
    expect(valued[1]?.usdValue).toBeCloseTo(15.02 * 0.9, 6);
  });

  it("keeps a price the API already set", () => {
    const priced = { ...shares("15"), usdValue: 16 };
    expect(withReceiptHoldingValues([priced], holdingIn(usdc))[0]?.usdValue).toBe(16);
  });
});

describe("withWalletReceiptTokenNames", () => {
  it("names a wallet's holdings over discovery, and discovery over held symbols", () => {
    expect(
      withWalletReceiptTokenNames(
        { MintA: "MintA", MintB: "MintB", MintC: "PYUSD" },
        new Map([
          ["MintA", "Discovery name"],
          ["MintB", "Shelf vault"],
        ]),
        new Map([["MintA", { label: "Off-shelf vault", tokenMint: "UsdcMint" }]])
      )
    ).toEqual({ MintA: "Off-shelf vault", MintB: "Shelf vault", MintC: "PYUSD" });
  });
});

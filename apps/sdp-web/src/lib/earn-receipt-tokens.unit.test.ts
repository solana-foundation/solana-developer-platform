import type { CustodyWalletTokenBalance } from "@sdp/types/custody";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { describe, expect, it } from "vitest";
import {
  projectReceiptHoldingsFromPositions,
  receiptDepositMintsFromStrategies,
  receiptHoldingsFromPositions,
  receiptHoldingValue,
  receiptTokensFromStrategies,
  withReceiptHoldingValues,
  withReceiptTokenNames,
  withWalletReceiptTokenNames,
} from "./earn-receipt-tokens";

const strategy = (name: string, shareMint?: string) => ({ name, shareMint });

describe("receiptDepositMintsFromStrategies", () => {
  it("maps each share mint to its strategy's one deposit mint, first strategy winning", () => {
    const mints = receiptDepositMintsFromStrategies([
      { shareMint: "ShareA", depositMints: ["Usdc"] },
      { depositMints: ["Usdt"] },
      { shareMint: "ShareB", depositMints: ["Usdc", "Usdt"] },
      { shareMint: "ShareA", depositMints: ["Pyusd"] },
      { shareMint: "ShareC", depositMints: [] },
    ]);
    // Several deposit mints, or none, leave no single token to stand for the shares.
    expect([...mints]).toEqual([["ShareA", "Usdc"]]);
  });
});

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

describe("projectReceiptHoldingsFromPositions", () => {
  const ADDRESSES = new Map([
    ["cwlt_a", "AddressA"],
    ["cwlt_b", "AddressB"],
    ["cwlt_a2", "AddressA"],
  ]);
  const inWallet = (walletId: string, shares?: string, tokenValue?: string) => ({
    ...holding("MintA", shares, tokenValue),
    source: { walletId },
  });
  const nameOnly = { label: "Steakhouse USDC", tokenMint: "UsdcMint" };

  it("sums one mint's shares and value across wallets", () => {
    const holdings = projectReceiptHoldingsFromPositions(
      [inWallet("cwlt_a", "3", "3.03"), inWallet("cwlt_b", "1.771955", "1.79")],
      ADDRESSES
    );
    expect(holdings.get("MintA")).toEqual({ ...nameOnly, shares: "4.771955", tokenValue: "4.82" });
  });

  it("keeps the name but no figures when a wallet holds the mint twice or a read failed", () => {
    const reopened = projectReceiptHoldingsFromPositions(
      [inWallet("cwlt_a", "3", "3.03"), inWallet("cwlt_a", "3", "3.03")],
      ADDRESSES
    );
    expect(reopened.get("MintA")).toEqual(nameOnly);
    const unread = projectReceiptHoldingsFromPositions(
      [inWallet("cwlt_a", "3", "3.03"), inWallet("cwlt_b", "1")],
      ADDRESSES
    );
    expect(unread.get("MintA")).toEqual(nameOnly);
  });

  // Both positions read the same on-chain shares; summing them would count $5 as $10.
  it("states no figures when two custody wallets on one address hold the mint", () => {
    const holdings = projectReceiptHoldingsFromPositions(
      [inWallet("cwlt_a", "5", "5"), inWallet("cwlt_a2", "5", "5")],
      ADDRESSES
    );
    expect(holdings.get("MintA")).toEqual(nameOnly);
  });

  it("states no figures for a holding outside the project's custody wallets", () => {
    const outside = projectReceiptHoldingsFromPositions(
      [{ ...holding("MintA", "3", "3.03"), source: { ownerAddress: "Owner111" } }],
      ADDRESSES
    );
    expect(outside.get("MintA")).toEqual(nameOnly);
    const unlisted = projectReceiptHoldingsFromPositions(
      [inWallet("cwlt_gone", "3", "3.03")],
      ADDRESSES
    );
    expect(unlisted.get("MintA")).toEqual(nameOnly);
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

  const usdcRow = (usdPrice?: number) => {
    const row: CustodyWalletTokenBalance = {
      token: "USDC",
      mint: usdc,
      amount: "100000000",
      uiAmount: "100",
      decimals: 6,
    };
    if (usdPrice !== undefined) {
      row.usdPrice = usdPrice;
      row.usdValue = 100 * usdPrice;
    }
    return row;
  };

  // The wallet deposited all its USDC, so no row quotes it: a dollar per USDC would overstate
  // the shares during a depeg.
  it("leaves a receipt token unpriced when nothing quotes its deposit token", () => {
    expect(withReceiptHoldingValues([shares("15")], holdingIn(usdc))[0]?.usdValue).toBeUndefined();
    expect(
      withReceiptHoldingValues([usdcRow(), shares("15")], holdingIn(usdc))[1]?.usdValue
    ).toBeUndefined();
  });

  it("leaves a receipt token out when the shares do not match", () => {
    expect(
      withReceiptHoldingValues([usdcRow(1), shares("14")], holdingIn(usdc))[1]?.usdValue
    ).toBeUndefined();
  });

  // 100 USDC at $0.90 plus shares worth 100 USDC is $180, not $190.
  it("values a receipt token at the deposit token's quoted price", () => {
    const valued = withReceiptHoldingValues([usdcRow(0.9), shares("15")], holdingIn(usdc));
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

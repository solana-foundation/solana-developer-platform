import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { describe, expect, it } from "vitest";
import { testTokenBalance } from "@/test/earn-funding-wallets";
import {
  exceedsSpendable,
  fundingMintDecimals,
  walletFundingMints,
  walletSpendable,
} from "./earn-deposit-funding";

const USDC = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const USDG = WELL_KNOWN_TOKENS.USDG.mints["mainnet-beta"].address;
const PYUSD = WELL_KNOWN_TOKENS.PYUSD.mints["mainnet-beta"].address;
const FUNDING_MINTS = [USDC, USDG, PYUSD];

describe("walletFundingMints", () => {
  it("offers the strategy's token first, then each swap source the wallet holds", () => {
    const wallet = {
      balances: [testTokenBalance(PYUSD, "12"), testTokenBalance(USDG, "0")],
    };
    // The deposit token stays first, held or not; a zero balance offers no swap.
    expect(walletFundingMints(FUNDING_MINTS, wallet)).toEqual([USDC, PYUSD]);
  });

  it("keeps direct funding without guessing which swap sources a wallet can spend", () => {
    expect(walletFundingMints(FUNDING_MINTS, { balances: undefined })).toEqual([USDC]);
    expect(walletFundingMints(FUNDING_MINTS, undefined)).toEqual([USDC]);
    const invalid = { ...testTokenBalance(USDG, "5"), uiAmount: "n/a" };
    expect(walletFundingMints(FUNDING_MINTS, { balances: [invalid] })).toEqual([USDC]);
  });

  it("offers nothing when the strategy funds in nothing", () => {
    expect(walletFundingMints([], { balances: [testTokenBalance(USDC, "5")] })).toEqual([]);
  });
});

describe("walletSpendable", () => {
  it("reads one row exactly as the wallet list wrote it", () => {
    expect(walletSpendable({ balances: [testTokenBalance(USDC, "1234.500001")] }, USDC)).toBe(
      "1234.500001"
    );
  });

  it("adds up a mint's rows, and holds none of a mint with no row", () => {
    const wallet = { balances: [testTokenBalance(PYUSD, "200.25"), testTokenBalance(PYUSD, "50")] };
    expect(walletSpendable(wallet, PYUSD)).toBe("250.25");
    expect(walletSpendable(wallet, USDC)).toBe("0");
  });

  it("knows nothing while the wallet's balances are unread", () => {
    expect(walletSpendable({ balances: undefined }, USDC)).toBeUndefined();
    expect(walletSpendable(undefined, USDC)).toBeUndefined();
  });
});

describe("exceedsSpendable", () => {
  it("blocks only an amount above the balance", () => {
    expect(exceedsSpendable("100.000001", "100")).toBe(true);
    expect(exceedsSpendable("100", "100")).toBe(false);
    expect(exceedsSpendable("1", "0")).toBe(true);
  });

  it("blocks nothing it cannot compare", () => {
    // An unread balance, an amount still being typed, or a zero amount the field rejects itself.
    expect(exceedsSpendable("5", undefined)).toBe(false);
    expect(exceedsSpendable("", "0")).toBe(false);
    expect(exceedsSpendable("0", "0")).toBe(false);
  });
});

describe("fundingMintDecimals", () => {
  it("takes the wallet's own row, else the curated catalogue, else nothing", () => {
    expect(fundingMintDecimals({ balances: [testTokenBalance(USDC, "1", 9)] }, USDC)).toBe(9);
    expect(fundingMintDecimals({ balances: [] }, PYUSD)).toBe(
      WELL_KNOWN_TOKENS.PYUSD.mints["mainnet-beta"].decimals
    );
    expect(fundingMintDecimals({ balances: [] }, "unlisted-mint")).toBeUndefined();
  });
});

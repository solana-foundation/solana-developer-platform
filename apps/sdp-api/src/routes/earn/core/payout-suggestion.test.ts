import { suggestedEarnPayoutMint } from "@sdp/types/earn";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { describe, expect, it } from "vitest";
import { payoutSwapInput } from "./prepare";

const USDC = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const USDT = WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address;
const PYUSD = WELL_KNOWN_TOKENS.PYUSD.mints["mainnet-beta"].address;

describe("suggestedEarnPayoutMint", () => {
  it("suggests the one stablecoin every deposit was swapped from", () => {
    expect(suggestedEarnPayoutMint([USDT, USDT], USDC, "mainnet-beta")).toBe(USDT);
  });

  it("suggests nothing without deposits", () => {
    expect(suggestedEarnPayoutMint([], USDC, "mainnet-beta")).toBeNull();
  });

  it("suggests nothing when a deposit used the deposit token", () => {
    expect(suggestedEarnPayoutMint([USDC], USDC, "mainnet-beta")).toBeNull();
    expect(suggestedEarnPayoutMint([USDT, USDC], USDC, "mainnet-beta")).toBeNull();
  });

  it("suggests nothing when deposits used different tokens", () => {
    expect(suggestedEarnPayoutMint([USDT, PYUSD], USDC, "mainnet-beta")).toBeNull();
  });

  it("suggests nothing when a deposit's funding token is unknown", () => {
    expect(suggestedEarnPayoutMint([USDT, null], USDC, "mainnet-beta")).toBeNull();
    expect(suggestedEarnPayoutMint([null], USDC, "mainnet-beta")).toBeNull();
  });

  it("suggests only supported swap stablecoins on a cluster that swaps", () => {
    expect(
      suggestedEarnPayoutMint(["So11111111111111111111111111111111111111112"], USDC, "mainnet-beta")
    ).toBeNull();
    expect(suggestedEarnPayoutMint([USDT], USDC, "devnet")).toBeNull();
  });
});

describe("payoutSwapInput", () => {
  const terms = (estimate: string, minimum: string | null = null) => ({
    expiresAt: null,
    estimate: { mint: USDC, value: estimate },
    minimum: minimum === null ? null : { mint: USDC, value: minimum },
    fees: null,
    options: [],
  });

  it("spends the exit's quote less ten base units, even where the exit enforces a lower floor", () => {
    expect(payoutSwapInput(terms("10", "9.95"), USDC)).toBe("9.99999");
    expect(payoutSwapInput(terms("1000.123456"), USDC)).toBe("1000.123446");
  });

  it("works in the token's base units, whatever the quote's printed precision", () => {
    expect(payoutSwapInput(terms("1"), USDC)).toBe("0.99999");
  });

  it("refuses a quote the allowance leaves nothing of", () => {
    expect(payoutSwapInput(terms("0.00001"), USDC)).toBeNull();
  });
});

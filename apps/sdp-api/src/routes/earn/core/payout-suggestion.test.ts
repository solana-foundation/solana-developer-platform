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

  it("spends the exit's floor where the exit enforces one", () => {
    expect(payoutSwapInput(terms("10", "9.95"), USDC, 50)).toBe("9.95");
  });

  it("buffers an unfloored quote in the token's base units, whatever its printed precision", () => {
    expect(payoutSwapInput(terms("10"), USDC, undefined)).toBe("9.99");
    expect(payoutSwapInput(terms("1"), USDC, undefined)).toBe("0.999");
    expect(payoutSwapInput(terms("10"), USDC, 50)).toBe("9.95");
  });

  it("refuses a quote the buffer leaves nothing of", () => {
    expect(payoutSwapInput(terms("0.000001"), USDC, undefined)).toBeNull();
  });
});

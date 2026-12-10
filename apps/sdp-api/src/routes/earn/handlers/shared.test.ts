import { runInClusterScope } from "@sdp/rpc/scope";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { describe, expect, it } from "vitest";
import { resolveDepositSwapRequest } from "./shared";

const DEVNET_USDC = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
const DEVNET_USDG = WELL_KNOWN_TOKENS.USDG.mints.devnet.address;
const MAINNET_USDC = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const MAINNET_USDG = WELL_KNOWN_TOKENS.USDG.mints["mainnet-beta"].address;
const MAINNET_USDT = WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address;

/** Resolve funding under the same cluster scope as the deposit route. */
function swapRequestIn(
  environment: SdpEnvironment,
  body: Parameters<typeof resolveDepositSwapRequest>[0]
) {
  const depositMint = environment === "sandbox" ? DEVNET_USDC : MAINNET_USDC;
  return runInClusterScope({ projectId: null, environment }, () =>
    resolveDepositSwapRequest(body, depositMint)
  );
}

describe("resolveDepositSwapRequest", () => {
  it("answers null when no source token is named", () => {
    expect(swapRequestIn("sandbox", {})).toBeNull();
  });

  it("requires a source mint when a swap tolerance is supplied", () => {
    expect(() => swapRequestIn("sandbox", { swapSlippageBps: 50 })).toThrowError(
      /requires sourceTokenMint/
    );
  });

  it("treats the strategy's deposit mint as a direct deposit in Sandbox", () => {
    expect(
      swapRequestIn("sandbox", { sourceTokenMint: DEVNET_USDC, swapSlippageBps: 75 })
    ).toBeNull();
  });

  it("accepts supported mainnet mints with the default or requested tolerance", () => {
    expect(swapRequestIn("production", { sourceTokenMint: MAINNET_USDG })).toEqual({
      sourceTokenMint: MAINNET_USDG,
      slippageBps: 2,
    });
    expect(
      swapRequestIn("production", { sourceTokenMint: MAINNET_USDT, swapSlippageBps: 100 })
    ).toEqual({ sourceTokenMint: MAINNET_USDT, slippageBps: 100 });
  });

  it("refuses swaps in Sandbox even when the source has a devnet mint", () => {
    expect(() => swapRequestIn("sandbox", { sourceTokenMint: DEVNET_USDG })).toThrowError(
      /Funding swaps are only available on Mainnet/
    );
  });

  it.each([DEVNET_USDG, WELL_KNOWN_TOKENS.OUSD.mints["mainnet-beta"].address])(
    "refuses mainnet swap funding from %s outside the pinned set",
    (sourceTokenMint) => {
      expect(() => swapRequestIn("production", { sourceTokenMint })).toThrowError(
        /not a supported swap funding token/
      );
    }
  );
});

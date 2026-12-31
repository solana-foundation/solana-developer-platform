import { EARN_SWAP_DEFAULT_SLIPPAGE_BPS, type EarnStrategy } from "@sdp/types/earn";
import { describe, expect, it } from "vitest";
import {
  defaultDepositSlippageBps,
  depositSlippageOf,
  earnDepositRequest,
} from "./earn-deposit-request";
import type { EarnSlippageChoice } from "./earn-slippage";

type SlippageStrategy = Pick<EarnStrategy, "depositSlippage">;

const AT_HALF: SlippageStrategy = {
  depositSlippage: { quoteRequired: true, defaultToleranceBps: 50 },
};
const AT_CUSTOM: SlippageStrategy = {
  depositSlippage: { quoteRequired: true, defaultToleranceBps: 30 },
};
const NO_TOLERANCE: SlippageStrategy = { depositSlippage: null };

const preset = (bps: number): EarnSlippageChoice => ({ kind: "preset", bps });
const custom = (text: string): EarnSlippageChoice => ({ kind: "custom", text });

describe("defaultDepositSlippageBps", () => {
  it("opens a swap on Jupiter's default, whatever the strategy's", () => {
    expect(defaultDepositSlippageBps(AT_HALF, true)).toBe(EARN_SWAP_DEFAULT_SLIPPAGE_BPS);
    expect(defaultDepositSlippageBps(NO_TOLERANCE, true)).toBe(EARN_SWAP_DEFAULT_SLIPPAGE_BPS);
  });

  it("opens a direct deposit on the strategy's default, else none", () => {
    expect(defaultDepositSlippageBps(AT_HALF, false)).toBe(50);
    expect(defaultDepositSlippageBps(NO_TOLERANCE, false)).toBeUndefined();
  });
});

describe("depositSlippageOf", () => {
  it.each<{
    name: string;
    strategy: SlippageStrategy;
    chosen: { choice: EarnSlippageChoice; swap: boolean } | null;
    swap: boolean;
    expected: ReturnType<typeof depositSlippageOf>;
  }>([
    {
      name: "a direct deposit opens on the strategy's preset",
      strategy: AT_HALF,
      chosen: null,
      swap: false,
      expected: { choice: preset(50), bps: 50, invalid: false },
    },
    {
      name: "a default that is no preset opens as Custom",
      strategy: AT_CUSTOM,
      chosen: null,
      swap: false,
      expected: { choice: custom("0.3"), bps: 30, invalid: false },
    },
    {
      name: "a swap opens on Jupiter's default",
      strategy: AT_HALF,
      chosen: null,
      swap: true,
      expected: { choice: custom("0.02"), bps: 2, invalid: false },
    },
    {
      name: "a strategy that takes no tolerance asks for none",
      strategy: NO_TOLERANCE,
      chosen: null,
      swap: false,
      expected: { choice: undefined, bps: undefined, invalid: false },
    },
    {
      name: "a previous direct choice stops applying when its policy is removed",
      strategy: NO_TOLERANCE,
      chosen: { choice: preset(100), swap: false },
      swap: false,
      expected: { choice: undefined, bps: undefined, invalid: false },
    },
    {
      name: "a choice holds while the deposit funds as it was chosen for",
      strategy: AT_HALF,
      chosen: { choice: preset(100), swap: false },
      swap: false,
      expected: { choice: preset(100), bps: 100, invalid: false },
    },
    {
      name: "a choice for a swap holds while it swaps",
      strategy: NO_TOLERANCE,
      chosen: { choice: custom("0.75"), swap: true },
      swap: true,
      expected: { choice: custom("0.75"), bps: 75, invalid: false },
    },
    {
      name: "a choice for a swap never carries to a direct deposit",
      strategy: AT_HALF,
      chosen: { choice: custom("0.75"), swap: true },
      swap: false,
      expected: { choice: preset(50), bps: 50, invalid: false },
    },
    {
      name: "a choice for a swap leaves a strategy with no tolerance asking for none",
      strategy: NO_TOLERANCE,
      chosen: { choice: custom("0.75"), swap: true },
      swap: false,
      expected: { choice: undefined, bps: undefined, invalid: false },
    },
    {
      name: "a direct choice never carries to a swap",
      strategy: AT_HALF,
      chosen: { choice: preset(100), swap: false },
      swap: true,
      expected: { choice: custom("0.02"), bps: 2, invalid: false },
    },
    {
      name: "the API's highest tolerance is allowed",
      strategy: AT_HALF,
      chosen: { choice: custom("5"), swap: false },
      swap: false,
      expected: { choice: custom("5"), bps: 500, invalid: false },
    },
    {
      name: "no tolerance at all is allowed",
      strategy: AT_HALF,
      chosen: { choice: custom("0"), swap: false },
      swap: false,
      expected: { choice: custom("0"), bps: 0, invalid: false },
    },
    {
      name: "a tolerance above the API's range blocks Review",
      strategy: AT_HALF,
      chosen: { choice: custom("5.01"), swap: false },
      swap: false,
      expected: { choice: custom("5.01"), bps: undefined, invalid: true },
    },
    {
      name: "text that is no tolerance blocks Review",
      strategy: AT_HALF,
      chosen: { choice: custom("abc"), swap: false },
      swap: false,
      expected: { choice: custom("abc"), bps: undefined, invalid: true },
    },
  ])("$name", ({ strategy, chosen, swap, expected }) => {
    expect(depositSlippageOf(strategy, chosen, swap, "en")).toStrictEqual(expected);
  });
});

describe("earnDepositRequest", () => {
  const request = (slippageBps: number | undefined) => ({
    strategyId: "strategy-1",
    walletId: "wallet-1",
    amount: { mint: "usdc-mint", value: "100" },
    slippageBps,
  });

  it("asks for the deposit with the tolerance sent, in the deposit dialog's key shape", () => {
    // The shape the deposit dialog claimed keys under, so a preparation retained before the
    // section shipped still retries under its key.
    const { intent, fingerprint } = earnDepositRequest("project-1", request(50));
    expect(intent).toStrictEqual({
      kind: "earn.deposit",
      strategyId: "strategy-1",
      source: { walletId: "wallet-1" },
      amount: { mint: "usdc-mint", value: "100" },
      slippageBps: 50,
    });
    expect(fingerprint).toBe(
      '["project-1","prepare","deposit","strategy-1","wallet-1","usdc-mint",false,"100",false,"token","50",null]'
    );
  });

  it("sends no tolerance when none applies, and keys that apart from zero", () => {
    const none = earnDepositRequest("project-1", request(undefined));
    expect(none.intent).not.toHaveProperty("slippageBps");
    expect(none.fingerprint).toBe(
      '["project-1","prepare","deposit","strategy-1","wallet-1","usdc-mint",false,"100",false,"token",null,null]'
    );
    const zero = earnDepositRequest("project-1", request(0));
    expect(zero.intent.slippageBps).toBe(0);
    expect(zero.fingerprint).not.toBe(none.fingerprint);
  });

  it("keys the tolerance sent, so the 0.5% preset and a typed 0.5 are one request", () => {
    const sent = (choice: EarnSlippageChoice) =>
      earnDepositRequest(
        "project-1",
        request(depositSlippageOf(AT_HALF, { choice, swap: false }, false, "en").bps)
      );
    const fromPreset = sent(preset(50));
    expect(sent(custom("0.5"))).toStrictEqual(fromPreset);
    expect(sent(custom("0.50"))).toStrictEqual(fromPreset);
    expect(sent(custom(".5%"))).toStrictEqual(fromPreset);
    // The strategy's own default opens on the same preset, so it claims the same key too.
    expect(
      earnDepositRequest("project-1", request(depositSlippageOf(AT_HALF, null, false, "en").bps))
    ).toStrictEqual(fromPreset);
    expect(sent(custom("0.51")).fingerprint).not.toBe(fromPreset.fingerprint);
  });

  it("claims a new key for any other change", () => {
    const base = earnDepositRequest("project-1", request(50)).fingerprint;
    const changed = [
      earnDepositRequest("project-2", request(50)),
      earnDepositRequest(undefined, request(50)),
      earnDepositRequest("project-1", { ...request(50), strategyId: "strategy-2" }),
      earnDepositRequest("project-1", { ...request(50), walletId: "wallet-2" }),
      earnDepositRequest("project-1", {
        ...request(50),
        amount: { mint: "pyusd-mint", value: "100" },
      }),
      earnDepositRequest("project-1", {
        ...request(50),
        amount: { mint: "usdc-mint", value: "101" },
      }),
      earnDepositRequest("project-1", request(2)),
    ].map((changedRequest) => changedRequest.fingerprint);
    expect(new Set([base, ...changed]).size).toBe(changed.length + 1);
  });
});

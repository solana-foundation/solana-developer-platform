import type { EarnCustomer } from "@sdp/types/earn-core";
import { describe, expect, it } from "vitest";
import {
  testCustomerPosition,
  testCustomerRecord,
  testCustomersSummary,
} from "@/test/earn-customers";
import { testEarnStrategy } from "@/test/earn-strategies";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import { customerFigures, customerViewFigures } from "./customer-summary";

const USDC = requiredWellKnownMint("USDC", "mainnet-beta");
const USDT = requiredWellKnownMint("USDT", "mainnet-beta");
const EURC = requiredWellKnownMint("EURC", "mainnet-beta");
const SOL = requiredWellKnownMint("SOL", "mainnet-beta");

function ratedStrategy(ref: string, apy: string) {
  const strategy = testEarnStrategy({ providerReference: ref });
  return { ...strategy, rate: { ...strategy.rate, value: apy } };
}
const strategies = [ratedStrategy("core", "0.04"), ratedStrategy("plus", "0.08")];

const core = { ref: "core", label: "Core USDC", value: "7" };
const plus = { ref: "plus", label: "Plus USDC", value: "1" };

describe("customerViewFigures", () => {
  it("adds dollar stablecoins into one earned amount and keeps other currencies apart", () => {
    const summary = testCustomersSummary([core], {
      closed: {
        earned: [
          { tokenMint: SOL, value: "0.000001" },
          { tokenMint: USDC, value: "-0.000003" },
          { tokenMint: USDT, value: "0.000001" },
        ],
      },
      active: { earned: [{ tokenMint: USDC, value: "9" }] },
    });

    expect(customerViewFigures(summary, "closed", strategies, "en").earned).toEqual({
      display: "+<0.01 SOL, ≈$0.00",
      exact: "0.000001 SOL, −$0.000002",
    });
  });

  it("withholds the earned amount of a currency with an unknown part, and only that one", () => {
    const summary = testCustomersSummary([core], {
      active: {
        earned: [
          { tokenMint: USDC, value: null },
          { tokenMint: USDT, value: "3" },
          { tokenMint: SOL, value: "2" },
        ],
      },
    });

    expect(customerViewFigures(summary, "active", strategies, "en").earned.display).toBe(
      "—, +2.00 SOL"
    );
  });

  it.each(["active", "all"] as const)("weights %s's APY by what each strategy holds", (view) => {
    const figures = customerViewFigures(testCustomersSummary([core, plus]), view, strategies, "en");

    expect(figures.apy).toBe("0.045");
  });

  it.each([
    {
      reason: "a position holds an intermediate token",
      view: "active",
      summary: testCustomersSummary([core], { active: { parIntermediatePositionCount: 1 } }),
    },
    {
      reason: "a holding is not in a dollar stablecoin",
      view: "active",
      summary: testCustomersSummary([core, { ...plus, tokenMint: EURC }]),
    },
    {
      reason: "a position could not be read",
      view: "active",
      summary: { ...testCustomersSummary([core]), unavailablePositionCount: 1 },
    },
    {
      reason: "the view holds nothing live",
      view: "closed",
      summary: testCustomersSummary([core]),
    },
  ] as const)("withholds APY while $reason", ({ view, summary }) => {
    expect(customerViewFigures(summary, view, strategies, "en").apy).toBeUndefined();
  });
});

describe("customerFigures", () => {
  const figures = (customer: Pick<EarnCustomer, "positions" | "history">) =>
    customerFigures(customer, strategies, "en", false);

  it("weights one wallet's APY by its own holdings and adds up its lifetime earnings", () => {
    const { apy, earned, activeStrategies } = figures({
      positions: [
        testCustomerPosition({ tokenValue: "3" }),
        testCustomerPosition({ providerReference: "plus", tokenValue: "1" }),
      ],
      history: [
        testCustomerRecord({ earned: "0.01" }),
        testCustomerRecord({ providerReference: "plus", earned: "0.01" }),
      ],
    });

    expect(apy).toBe("0.05");
    expect(earned.display).toBe("+$0.02");
    expect(activeStrategies).toBe(2);
  });

  it("leaves a holding without a ledger out of settled amounts and withholds earnings for it", () => {
    const { deposits, withdrawals, earned } = figures({
      positions: [],
      history: [
        testCustomerRecord({ deposits: "5", withdrawals: "4.999998" }),
        testCustomerRecord({
          providerReference: "watched",
          tracked: false,
          deposits: null,
          withdrawals: null,
          earned: null,
        }),
      ],
    });

    expect({ deposits, withdrawals, earned: earned.display }).toEqual({
      deposits: "$5.00",
      withdrawals: "$4.999998",
      earned: "—",
    });
  });

  it("keeps currencies apart and never counts a missing payout or a pending record as zero", () => {
    const { deposits, withdrawals, earned } = figures({
      positions: [],
      history: [
        testCustomerRecord({ deposits: "3", withdrawals: "3" }),
        testCustomerRecord({
          providerReference: "sol",
          tokenMint: SOL,
          deposits: "2",
          withdrawals: null,
          earned: "2",
          pending: true,
        }),
      ],
    });

    expect({ deposits, withdrawals, earned: earned.display }).toEqual({
      deposits: "$3.00, 2.00 SOL",
      withdrawals: "$3.00, — SOL",
      earned: "$0.00, — SOL",
    });
  });

  it("withholds past earnings when a new position re-enters the same strategy", () => {
    const { deposits, earned } = figures({
      positions: [testCustomerPosition({ id: "reentered", tokenValue: "6" })],
      history: [testCustomerRecord({ deposits: "3", earned: "0.5" })],
    });

    expect(earned.display).toBe("—");
    expect(deposits).toBe("$3.00");
  });
});

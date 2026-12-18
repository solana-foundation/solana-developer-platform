import { describe, expect, it } from "vitest";
import { withdrawalCredit } from "./withdrawal-credit";

const usdc = (baseUnits: bigint) => ({ baseUnits, decimals: 6 });

describe("withdrawalCredit", () => {
  it("settles a plain withdrawal from the deposit-token change", () => {
    expect(withdrawalCredit(usdc(4_500_000n), null)).toEqual({
      tokenAmountSettled: "4.5",
      payoutSwapSettled: null,
    });
    expect(withdrawalCredit(usdc(0n), null)).toBeNull();
    expect(withdrawalCredit(null, null)).toBeNull();
  });

  it("adds a payout swap's input back to the exit and records what it delivered", () => {
    expect(withdrawalCredit(usdc(10n), { input: "4.49999", delivered: usdc(4_490_000n) })).toEqual({
      tokenAmountSettled: "4.5",
      payoutSwapSettled: "4.49",
    });
  });

  it("settles a payout swap that spent the whole exit", () => {
    expect(withdrawalCredit(usdc(0n), { input: "4.5", delivered: usdc(4_490_000n) })).toEqual({
      tokenAmountSettled: "4.5",
      payoutSwapSettled: "4.49",
    });
  });

  it("records neither amount without the swap's delivery or with a fallen balance", () => {
    expect(withdrawalCredit(usdc(10n), { input: "4.49999", delivered: null })).toBeNull();
    expect(withdrawalCredit(usdc(10n), { input: "4.49999", delivered: usdc(0n) })).toBeNull();
    expect(
      withdrawalCredit(usdc(-1n), { input: "4.49999", delivered: usdc(4_490_000n) })
    ).toBeNull();
  });
});

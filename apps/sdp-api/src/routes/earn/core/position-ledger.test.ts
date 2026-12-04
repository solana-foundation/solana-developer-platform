import { describe, expect, it, vi } from "vitest";
import type {
  EarnPositionRow,
  WalletMovementTotals,
} from "@/db/repositories/earn-movements.repository";
import {
  combineSettledPrincipals,
  earnedFigures,
  readSettledPrincipals,
  settledPrincipal,
} from "./position-ledger";

const settled: WalletMovementTotals = {
  finalizedDeposits: "4",
  unvaluedDepositCount: 0,
  finalizedWithdrawals: "1.5",
  finalizedWithdrawalCount: 1,
  unvaluedWithdrawalCount: 0,
  unsettledMovementCount: 0,
  openWithdrawalRequestCount: 0,
};

describe("Earn position ledger", () => {
  it("states a principal only while every movement is settled and valued", () => {
    expect(settledPrincipal(settled)).toEqual({ deposits: "4", payouts: "1.5" });
    for (const count of [
      "unvaluedDepositCount",
      "unvaluedWithdrawalCount",
      "unsettledMovementCount",
      "openWithdrawalRequestCount",
    ] as const) {
      expect(settledPrincipal({ ...settled, [count]: 1 })).toBeNull();
    }
    expect(settledPrincipal(undefined)).toBeNull();
  });

  it("derives signed figures from unsigned ledger sums", () => {
    expect(earnedFigures({ deposits: "4", payouts: "1.5" }, "10")).toEqual({
      costBasis: "2.5",
      earned: "7.5",
    });
    expect(earnedFigures({ deposits: "4", payouts: "5" }, "10")).toEqual({
      costBasis: "-1",
      earned: "11",
    });
    expect(earnedFigures({ deposits: "10", payouts: "0" }, "9.5")).toEqual({
      costBasis: "10",
      earned: "-0.5",
    });
    expect(earnedFigures({ deposits: "4", payouts: "0" }, undefined)).toEqual({
      costBasis: "4",
      earned: null,
    });
    expect(earnedFigures(null, "10")).toEqual({ costBasis: null, earned: null });
  });

  it("combines claims only when every one is known", () => {
    expect(
      combineSettledPrincipals([
        { deposits: "3", payouts: "0" },
        { deposits: "2", payouts: "0.5" },
      ])
    ).toEqual({ deposits: "5", payouts: "0.5" });
    expect(combineSettledPrincipals([{ deposits: "3", payouts: "0" }, null])).toBeNull();
  });

  it("reads the ledger once, only for holdings with known history", async () => {
    const aggregateWalletMovements = vi.fn(async () => new Map([["tracked", settled]]));
    const rows = [
      { id: "tracked", cost_basis_known: true },
      { id: "unread", cost_basis_known: true },
      { id: "imported", cost_basis_known: false },
      { id: "discovered", cost_basis_known: false },
    ] as EarnPositionRow[];
    const principals = await readSettledPrincipals(
      { aggregateWalletMovements },
      { organizationId: "org", environment: "sandbox" },
      rows,
      new Set(["discovered"])
    );
    expect(aggregateWalletMovements).toHaveBeenCalledTimes(1);
    expect(aggregateWalletMovements).toHaveBeenCalledWith({
      organizationId: "org",
      environment: "sandbox",
      positionIds: ["tracked", "unread"],
    });
    expect(principals).toEqual(
      new Map([
        ["tracked", { deposits: "4", payouts: "1.5" }],
        ["unread", null],
      ])
    );
  });
});

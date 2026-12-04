import { describe, expect, it, vi } from "vitest";
import type { WalletMovementTotals } from "@/db/repositories/earn-movements.repository";
import {
  combineSettledPrincipals,
  earnedFigures,
  LIVE_READ_LEDGER_MARGIN_MS,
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
  recentChangeCount: 0,
};
const principal = (deposits: string, payouts: string, changedNearLiveRead: boolean) => ({
  deposits,
  payouts,
  changedNearLiveRead,
});

describe("Earn position ledger", () => {
  it("states a principal only while every movement is settled and valued", () => {
    expect(settledPrincipal(settled)).toEqual(principal("4", "1.5", false));
    for (const count of [
      "unvaluedDepositCount",
      "unvaluedWithdrawalCount",
      "unsettledMovementCount",
      "openWithdrawalRequestCount",
    ] as const) {
      expect(settledPrincipal({ ...settled, [count]: 1 })).toBeNull();
    }
    expect(settledPrincipal(undefined)).toBeNull();
    expect(settledPrincipal({ ...settled, recentChangeCount: 2 })).toEqual(
      principal("4", "1.5", true)
    );
  });

  it("derives signed figures from unsigned ledger sums", () => {
    expect(earnedFigures(principal("4", "1.5", false), "10")).toEqual({
      costBasis: "2.5",
      earned: "7.5",
    });
    expect(earnedFigures(principal("4", "5", false), "10")).toEqual({
      costBasis: "-1",
      earned: "11",
    });
    expect(earnedFigures(principal("10", "0", false), "9.5")).toEqual({
      costBasis: "10",
      earned: "-0.5",
    });
    expect(earnedFigures(principal("4", "0", false), undefined)).toEqual({
      costBasis: "4",
      earned: null,
    });
    expect(earnedFigures(null, "10")).toEqual({ costBasis: null, earned: null });
  });

  it("keeps the cost basis but withholds earned when the ledger changed near the live read", () => {
    expect(earnedFigures(principal("4", "1.5", true), "10")).toEqual({
      costBasis: "2.5",
      earned: null,
    });
  });

  it("combines claims only when every one is known", () => {
    expect(
      combineSettledPrincipals([principal("3", "0", false), principal("2", "0.5", false)])
    ).toEqual(principal("5", "0.5", false));
    expect(
      combineSettledPrincipals([principal("3", "0", false), principal("2", "0", true)])
    ).toEqual(principal("5", "0", true));
    expect(combineSettledPrincipals([principal("3", "0", false), null])).toBeNull();
  });

  it("reads the ledger once, only for holdings with known history", async () => {
    const aggregateWalletMovements = vi.fn(async () => new Map([["tracked", settled]]));
    const startedAt = Date.parse("2026-12-04T12:00:00.000Z");
    // Imported and discovered holdings both carry cost_basis_known: false.
    const principals = await readSettledPrincipals(
      { aggregateWalletMovements },
      { organizationId: "org", environment: "sandbox" },
      [
        { id: "tracked", cost_basis_known: true },
        { id: "unread", cost_basis_known: true },
        { id: "imported", cost_basis_known: false },
        { id: "discovered", cost_basis_known: false },
      ],
      startedAt
    );
    expect(aggregateWalletMovements).toHaveBeenCalledTimes(1);
    expect(aggregateWalletMovements).toHaveBeenCalledWith({
      organizationId: "org",
      environment: "sandbox",
      positionIds: ["tracked", "unread"],
      changedSince: new Date(startedAt - LIVE_READ_LEDGER_MARGIN_MS).toISOString(),
    });
    expect(principals).toEqual(
      new Map([
        ["tracked", principal("4", "1.5", false)],
        ["unread", null],
      ])
    );
  });
});

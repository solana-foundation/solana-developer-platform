import { describe, expect, it, vi } from "vitest";
import type { PositionLedgerTotals } from "@/db/repositories/earn-movements.repository";
import {
  combineSettledPrincipals,
  earnedFigures,
  holdingPrincipal,
  readSettledPrincipals,
  settledPrincipal,
  settledPrincipalOf,
} from "./position-ledger";

const settled: PositionLedgerTotals = {
  settledShares: "2",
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
    expect(settledPrincipal(settled)).toEqual({
      ...principal("4", "1.5", false),
      settledShares: "2",
    });
    for (const count of [
      "unvaluedDepositCount",
      "unvaluedWithdrawalCount",
      "unsettledMovementCount",
      "openWithdrawalRequestCount",
    ] as const) {
      expect(settledPrincipal({ ...settled, [count]: 1 })).toBeNull();
    }
    expect(settledPrincipal(undefined)).toBeNull();
    expect(settledPrincipal({ ...settled, recentChangeCount: 2 })).toEqual({
      ...principal("4", "1.5", true),
      settledShares: "2",
    });
  });

  it("compares exact units per holding even when the value changes", () => {
    const claim = settledPrincipal({ ...settled, settledShares: "2.000000001" });
    expect(holdingPrincipal([claim], "2.0000000010")).toEqual(claim);
    expect(holdingPrincipal([claim], "2")).toBeNull();
    const exit = settledPrincipal({ ...settled, settledShares: "-0.000000001" });
    expect(holdingPrincipal([claim, exit], "2")).toEqual(principal("8", "3", false));
    expect(holdingPrincipal([claim], "2.000000002")).toBeNull();
    expect(
      holdingPrincipal([settledPrincipal({ ...settled, settledShares: null })], "2")
    ).toBeNull();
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
    expect(earnedFigures(null, "10")).toEqual({ costBasis: null, earned: null });
  });

  it("keeps a sub-cent withdrawal-quote difference exact and withholds it during settlement", () => {
    expect(earnedFigures(principal("0.5", "0", false), "0.499999")).toEqual({
      costBasis: "0.5",
      earned: "-0.000001",
    });
    expect(earnedFigures(principal("0.5", "0", true), "0.499999").earned).toBeNull();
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
    const aggregatePositionLedgers = vi.fn(async () => new Map([["tracked", settled]]));
    const startedAt = Date.parse("2026-12-04T12:00:00.000Z");
    // Imported and discovered holdings both carry cost_basis_known: false.
    const principals = await readSettledPrincipals(
      { aggregatePositionLedgers, recordPositionObservations: vi.fn() },
      { organizationId: "org", environment: "sandbox" },
      [
        { id: "tracked", cost_basis_known: true },
        { id: "unread", cost_basis_known: true },
        { id: "imported", cost_basis_known: false },
        { id: "discovered", cost_basis_known: false },
      ],
      startedAt,
      new Map()
    );
    expect(aggregatePositionLedgers).toHaveBeenCalledTimes(1);
    expect(aggregatePositionLedgers).toHaveBeenCalledWith({
      organizationId: "org",
      environment: "sandbox",
      positionIds: ["tracked", "unread"],
      changedSince: "2026-12-04T11:59:30.000Z",
    });
    expect(principals).toEqual(
      new Map([
        ["tracked", { ...principal("4", "1.5", false), settledShares: "2" }],
        ["unread", null],
        ["imported", null],
        ["discovered", null],
      ])
    );
    expect(settledPrincipalOf(principals, "imported")).toBeNull();
    expect(() => settledPrincipalOf(principals, "never-read")).toThrow(
      "Earn position is missing its ledger read"
    );
  });
});

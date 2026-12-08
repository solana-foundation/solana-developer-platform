import type { Operation } from "@sdp/types/operations";
import { describe, expect, it } from "vitest";
import {
  type EarnMovement,
  type EarnMovementStatusText,
  earnMovementHolding,
  earnMovementStatus,
  isEarnMovement,
} from "./earn-movement-status";

type Outcome = NonNullable<Operation["result"]>["settlementOutcome"];

type MovementStatus = EarnMovement["status"];

function movement(
  kind: Operation["kind"],
  status: MovementStatus,
  settlementOutcome: Outcome = null
): EarnMovement<Pick<Operation, "kind" | "status" | "result">> {
  return {
    kind,
    status,
    result:
      settlementOutcome === null
        ? null
        : {
            positionId: "position",
            signature: null,
            source: { walletId: "wallet" },
            settledAmount: null,
            settlementOutcome,
          },
  };
}

describe("earnMovementStatus", () => {
  it.each<[Operation["kind"], MovementStatus, Outcome, EarnMovementStatusText]>([
    ["earn.deposit", "queued", null, { word: "depositing", tone: "progress" }],
    ["earn.deposit", "awaiting_signature", null, { word: "depositing", tone: "progress" }],
    ["earn.deposit", "submitted", null, { word: "depositing", tone: "progress" }],
    ["earn.deposit", "settling", null, { word: "depositing", tone: "progress" }],
    ["earn.deposit", "completed", "delivered", { word: "deposited", tone: "positive" }],
    ["earn.deposit", "failed", null, { word: "depositFailed", tone: "critical" }],
    ["earn.deposit", "cancelled", null, { word: "cancelled", tone: "neutral" }],
    ["earn.withdraw", "submitted", null, { word: "withdrawing", tone: "progress" }],
    ["earn.withdraw", "settling", null, { word: "withdrawing", tone: "progress" }],
    ["earn.withdraw", "completed", "delivered", { word: "withdrawn", tone: "positive" }],
    ["earn.withdraw", "completed", null, { word: "withdrawn", tone: "positive" }],
    ["earn.withdraw", "completed", "recovered", { word: "recovered", tone: "neutral" }],
    ["earn.withdraw", "failed", null, { word: "withdrawalFailed", tone: "critical" }],
    ["earn.withdraw", "cancelled", "cancelled", { word: "sharesReturned", tone: "neutral" }],
    ["earn.withdraw", "cancelled", null, { word: "cancelled", tone: "neutral" }],
  ])("reads a %s that is %s (%s) as its word", (kind, status, outcome, expected) => {
    expect(earnMovementStatus(movement(kind, status, outcome))).toEqual(expected);
  });
});

describe("earnMovementHolding", () => {
  const strategies = [{ id: "strategy-kamino", name: "Kamino Vault USDC" }];
  const positions = [
    { id: "position-kamino", label: "Kamino position", providerReference: "vault-kamino" },
    { id: "position-unnamed", label: "", providerReference: "vault-unnamed" },
  ];
  const deposit: Pick<Operation, "intent" | "result"> = {
    intent: {
      kind: "earn.deposit",
      strategyId: "strategy-kamino",
      source: { walletId: "wallet" },
      amount: { mint: "mint", value: "250" },
    },
    result: null,
  };
  const withdrawal = (
    positionId: string,
    strategyId?: string
  ): Pick<Operation, "intent" | "result"> => ({
    intent: { kind: "earn.withdraw", positionId, amount: { kind: "all" } },
    result:
      strategyId === undefined
        ? null
        : {
            positionId,
            strategyId,
            signature: null,
            source: { walletId: "wallet" },
            settledAmount: null,
            settlementOutcome: null,
          },
  });

  it("names a deposit by its strategy and a withdrawal by its position", () => {
    expect(earnMovementHolding(deposit, strategies, positions)).toEqual({
      name: "Kamino Vault USDC",
      strategy: strategies[0],
      position: undefined,
    });
    expect(earnMovementHolding(withdrawal("position-kamino"), strategies, positions)).toEqual({
      name: "Kamino position",
      strategy: undefined,
      position: positions[0],
    });
    // A position the provider left unnamed goes by its reference, as every surface names it.
    expect(earnMovementHolding(withdrawal("position-unnamed"), strategies, positions).name).toBe(
      "vault-unnamed"
    );
  });

  it("names a withdrawal whose position is gone by the strategy SDP recorded", () => {
    const gone = withdrawal("position-gone", "strategy-kamino");
    expect(earnMovementHolding(gone, strategies, positions).name).toBe("Kamino Vault USDC");
    expect(earnMovementHolding(gone, undefined, undefined).name).toBeUndefined();
  });
});

describe("isEarnMovement", () => {
  it("leaves out a preparation nobody submitted and keeps everything after it", () => {
    expect(isEarnMovement({ status: "prepared" })).toBe(false);
    for (const status of [
      "queued",
      "awaiting_signature",
      "submitted",
      "settling",
      "completed",
      "failed",
      "cancelled",
    ] as const) {
      expect(isEarnMovement({ status })).toBe(true);
    }
  });
});

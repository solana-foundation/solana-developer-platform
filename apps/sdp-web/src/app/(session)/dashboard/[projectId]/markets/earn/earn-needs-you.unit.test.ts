import type { Operation } from "@sdp/types/operations";
import { describe, expect, it } from "vitest";
import { earnNeedsYouItems } from "./earn-needs-you";

function operation(overrides: Partial<Operation>): Operation {
  return {
    id: "operation",
    kind: "earn.deposit",
    status: "completed",
    environment: "sandbox",
    intent: {
      kind: "earn.deposit",
      strategyId: "strategy",
      source: { walletId: "wallet" },
      amount: { mint: "usdc", value: "400" },
    },
    actionId: "action",
    version: 1,
    nextAction: null,
    terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
    buildRef: null,
    resourceRef: null,
    result: null,
    canCancel: false,
    cancelRequestedAt: null,
    error: null,
    createdAt: "2026-11-12T00:00:00Z",
    updatedAt: "2026-11-12T00:05:00Z",
    ...overrides,
  };
}

const failedDeposit = (overrides: Partial<Operation> = {}) =>
  operation({
    id: "failed",
    status: "failed",
    error: { code: "TRANSACTION_EXPIRED", message: "The signed transaction expired" },
    ...overrides,
  });

const withdrawal = (id: string, positionId: string, overrides: Partial<Operation> = {}) =>
  operation({
    id,
    kind: "earn.withdraw",
    status: "prepared",
    intent: { kind: "earn.withdraw", positionId, amount: { kind: "all" } },
    nextAction: { type: "select_option" },
    ...overrides,
  });

describe("earnNeedsYouItems", () => {
  it("lists a failed deposit from the time it failed", () => {
    expect(earnNeedsYouItems([failedDeposit()])).toEqual([
      { operation: failedDeposit(), reason: "deposit_failed", since: "2026-11-12T00:05:00Z" },
    ]);
  });

  it.each<[string, Operation["status"]]>([
    ["is under way", "submitted"],
    ["completed", "completed"],
    ["failed too", "failed"],
    ["was cancelled", "cancelled"],
    ["sits unsigned", "prepared"],
  ])("lets a newer attempt that %s replace an older failure", (_, status) => {
    const retry = operation({ id: "retry", status, createdAt: "2026-11-13T00:00:00Z" });
    const items = earnNeedsYouItems([retry, failedDeposit()]);
    expect(items.map(({ operation }) => operation.id)).toEqual(
      status === "failed" ? ["retry"] : []
    );
  });

  it("skips a deposit its owner cancelled, even when it ends failed", () => {
    const cancelled = failedDeposit({ cancelRequestedAt: "2026-11-12T00:01:00Z" });
    expect(earnNeedsYouItems([cancelled])).toEqual([]);
  });

  it("keeps a failure that a deposit from another wallet or into another strategy doesn't touch", () => {
    const otherWallet = operation({
      id: "other-wallet",
      createdAt: "2026-11-13T00:00:00Z",
      intent: {
        kind: "earn.deposit",
        strategyId: "strategy",
        source: { walletId: "other" },
        amount: { mint: "usdc", value: "1" },
      },
    });
    const otherStrategy = operation({
      id: "other-strategy",
      createdAt: "2026-11-13T00:00:00Z",
      intent: {
        kind: "earn.deposit",
        strategyId: "other",
        source: { walletId: "wallet" },
        amount: { mint: "usdc", value: "1" },
      },
    });
    const items = earnNeedsYouItems([otherWallet, otherStrategy, failedDeposit()]);
    expect(items.map(({ operation }) => operation.id)).toEqual(["failed"]);
  });

  it("lists a recovery waiting on its route, the latest withdrawal per position deciding", () => {
    const abandoned = withdrawal("abandoned", "position", { createdAt: "2026-11-20T00:00:00Z" });
    const latest = withdrawal("latest", "position", { createdAt: "2026-11-21T00:00:00Z" });
    const elsewhere = withdrawal("elsewhere", "other", { createdAt: "2026-11-19T00:00:00Z" });
    expect(earnNeedsYouItems([abandoned, latest, elsewhere])).toEqual([
      { operation: elsewhere, reason: "choose_route", since: "2026-11-19T00:00:00Z" },
      { operation: latest, reason: "choose_route", since: "2026-11-21T00:00:00Z" },
    ]);

    // Once the owner withdraws from the position again, an abandoned recovery stops waiting.
    const chosen = withdrawal("chosen", "position", {
      status: "submitted",
      nextAction: { type: "wait", reason: "Waiting for confirmation" },
      createdAt: "2026-11-22T00:00:00Z",
    });
    expect(earnNeedsYouItems([chosen, abandoned, latest])).toEqual([]);
  });

  it("keys a withdrawal by the position SDP recorded, so a later exit naming its holding counts", () => {
    const abandoned = withdrawal("abandoned", "recorded", { createdAt: "2026-11-20T00:00:00Z" });
    const later = withdrawal("later", "discovered", {
      status: "submitted",
      nextAction: { type: "wait", reason: "Waiting for confirmation" },
      result: {
        positionId: "recorded",
        source: { walletId: "wallet" },
        signature: null,
        settledAmount: null,
        settlementOutcome: null,
      },
      createdAt: "2026-11-21T00:00:00Z",
    });
    expect(earnNeedsYouItems([later, abandoned])).toEqual([]);
  });

  it("lists nothing for work that waits on no one, a preparation closed unsigned included", () => {
    const unsigned = operation({
      id: "unsigned",
      status: "prepared",
      nextAction: { type: "refresh" },
      terms: {
        expiresAt: "2026-11-12T00:01:00Z",
        estimate: null,
        minimum: null,
        fees: null,
        options: [],
      },
    });
    const settling = withdrawal("settling", "queued", {
      status: "settling",
      resourceRef: { kind: "earn.withdrawal_request", id: "request" },
      nextAction: { type: "wait", reason: "Waiting for the provider" },
    });
    expect(earnNeedsYouItems([unsigned, settling])).toEqual([]);
  });

  it("orders the items by how long each has waited", () => {
    const route = withdrawal("route", "position", { createdAt: "2026-11-01T00:00:00Z" });
    const items = earnNeedsYouItems([failedDeposit(), route]);
    expect(items.map(({ operation }) => operation.id)).toEqual(["route", "failed"]);
  });
});

import type { Operation, OperationWithdrawalRequest } from "@sdp/types/operations";
import { describe, expect, it } from "vitest";
import { earnNeedsYouItems, earnRouteChoicesByPosition } from "./earn-needs-you";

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
    error: { code: "FEE_BALANCE", message: "The wallet was short of SOL for the fee." },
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

/** A custody withdrawal whose provider request SDP last recorded in `status`. */
const queued = (
  id: string,
  status: OperationWithdrawalRequest["status"],
  overrides: Partial<Operation> = {},
  request: Partial<OperationWithdrawalRequest> = {}
) =>
  withdrawal(id, "position", {
    status: "settling",
    nextAction: { type: "wait", reason: "Waiting for the provider" },
    resourceRef: { kind: "earn.withdrawal_request", id: `request-${id}` },
    result: {
      positionId: "position",
      source: { walletId: "wallet" },
      signature: "signature",
      settledAmount: null,
      withdrawalRequest: {
        status,
        paymentCanStartAt: "2026-09-05T10:12:00Z",
        sharesRecoverableAfter: "2026-09-12T10:12:00Z",
        ...request,
      },
      settlementOutcome: null,
    },
    createdAt: "2026-09-05T10:12:00Z",
    updatedAt: "2026-09-12T10:13:00Z",
    ...overrides,
  });

describe("earnNeedsYouItems", () => {
  it("lists a failed deposit from the time it failed", () => {
    expect(earnNeedsYouItems([failedDeposit()])).toEqual([
      { operation: failedDeposit(), reason: "deposit_failed", since: "2026-11-12T00:05:00Z" },
    ]);
  });

  it("lists a deposit whose transaction expired unconfirmed as expired, not failed", () => {
    const expired = failedDeposit({
      error: { code: "TRANSACTION_EXPIRED", message: "The signed transaction expired" },
    });
    expect(earnNeedsYouItems([expired])).toEqual([
      { operation: expired, reason: "deposit_expired", since: "2026-11-12T00:05:00Z" },
    ]);
  });

  it("lists an unpaid request from the end of its payment window, beside a newer waiting one", () => {
    // The design's case: a request on the position that ended unpaid, then a newer one still
    // waiting on payment. Only the first waits on someone, and it lists though it isn't latest.
    const unpaid = queued("unpaid", "expired_cancelable");
    const waiting = queued(
      "waiting",
      "pending",
      { createdAt: "2026-09-19T09:00:00Z", updatedAt: "2026-09-19T09:01:00Z" },
      { paymentCanStartAt: "2026-09-19T09:00:00Z", sharesRecoverableAfter: null }
    );
    expect(earnNeedsYouItems([waiting, unpaid])).toEqual([
      { operation: unpaid, reason: "withdrawal_not_paid", since: "2026-09-12T10:12:00Z" },
    ]);
  });

  it("lists each unpaid request on a position", () => {
    const first = queued("first", "expired_cancelable");
    const second = queued(
      "second",
      "expired_cancelable",
      { createdAt: "2026-09-06T00:00:00Z", updatedAt: "2026-09-14T00:00:00Z" },
      { sharesRecoverableAfter: "2026-09-13T10:12:00Z" }
    );
    expect(earnNeedsYouItems([second, first])).toEqual([
      { operation: first, reason: "withdrawal_not_paid", since: "2026-09-12T10:12:00Z" },
      { operation: second, reason: "withdrawal_not_paid", since: "2026-09-13T10:12:00Z" },
    ]);
  });

  it.each<[string, Operation]>([
    // The API dates a request once it observes it, before it can expire.
    [
      "SDP has not dated",
      queued("undated", "expired_cancelable", {}, { sharesRecoverableAfter: null }),
    ],
    ["still waits on payment", queued("pending", "pending")],
    ["is in its payment window", queued("fulfillable", "fulfillable")],
    ["is returning its shares", queued("cancelling", "cancelling")],
    ["closed with an outcome SDP is checking", queued("closed", "closed_or_unknown")],
    [
      "had its shares returned",
      queued("returned", "cancelled", { status: "cancelled", nextAction: null }),
    ],
    [
      "belongs to an owner wallet",
      queued("owner", "expired_cancelable", {
        result: {
          positionId: "position",
          source: { ownerAddress: "owner" },
          signature: "signature",
          settledAmount: null,
          withdrawalRequest: {
            status: "expired_cancelable",
            paymentCanStartAt: null,
            sharesRecoverableAfter: "2026-09-12T10:12:00Z",
          },
          settlementOutcome: null,
        },
      }),
    ],
  ])("lists no request that %s", (_, request) => {
    expect(earnNeedsYouItems([request])).toEqual([]);
  });

  it("lists a route choice on a position an unpaid request lists once, as that request", () => {
    const unpaid = queued("unpaid", "expired_cancelable");
    const choice = withdrawal("choice", "position", { createdAt: "2026-12-01T00:00:00Z" });
    const elsewhere = withdrawal("elsewhere", "other", { createdAt: "2026-12-02T00:00:00Z" });
    // The request's row carries the choice, which it opens where no record answers it.
    expect(earnNeedsYouItems([elsewhere, choice, unpaid])).toEqual([
      {
        operation: unpaid,
        reason: "withdrawal_not_paid",
        since: "2026-09-12T10:12:00Z",
        routeChoice: choice,
      },
      { operation: elsewhere, reason: "choose_route", since: "2026-12-02T00:00:00Z" },
    ]);
    // Get shares back still answers the choice its row stands for.
    const choices = earnRouteChoicesByPosition([elsewhere, choice, unpaid]);
    expect(choices.get("position")).toBe(choice);
    expect(choices.get("other")).toBe(elsewhere);
    // A choice the request came after no longer waits, so the row carries none.
    const older = withdrawal("older", "position", { createdAt: "2026-09-01T00:00:00Z" });
    expect(earnNeedsYouItems([older, unpaid])).toEqual([
      { operation: unpaid, reason: "withdrawal_not_paid", since: "2026-09-12T10:12:00Z" },
    ]);
    expect(earnNeedsYouItems([older, unpaid])[0]?.routeChoice).toBeUndefined();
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

  it.each(["SIGNING_REJECTED", "CUSTODY_EXECUTION_REFUSED"])(
    "keeps an automatically stopped deposit visible after %s",
    (code) => {
      const deposit = failedDeposit({ error: { code, message: "Access was revoked" } });
      expect(earnNeedsYouItems([deposit])).toMatchObject([
        { operation: deposit, reason: "deposit_failed" },
      ]);
    }
  );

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

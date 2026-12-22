import {
  EARN_VAULT_WITHDRAWAL_REQUEST_STATUSES,
  type EarnVaultWithdrawalRequestStatus,
} from "@sdp/types/earn";
import type { Operation } from "@sdp/types/operations";
import { describe, expect, it } from "vitest";
import {
  earnWithdrawalPositionIds,
  firstRecoverableWithdrawal,
  isWithdrawalPosition,
  type ProviderRequestState,
  providerRequestState,
  requestPastWaiting,
  reviewRecoveryPosition,
} from "./earn-withdrawal-recovery";

function operation(overrides: Partial<Operation>): Operation {
  return {
    id: "operation",
    kind: "earn.withdraw",
    status: "settling",
    environment: "sandbox",
    intent: { kind: "earn.withdraw", positionId: "discovered", amount: { kind: "all" } },
    actionId: "action",
    version: 1,
    nextAction: null,
    terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
    buildRef: null,
    resourceRef: null,
    result: {
      positionId: "recorded",
      source: { walletId: "wallet" },
      signature: null,
      settledAmount: null,
      settlementOutcome: null,
    },
    canCancel: false,
    cancelRequestedAt: null,
    error: null,
    createdAt: "2026-11-12T00:00:00Z",
    updatedAt: "2026-11-12T00:00:00Z",
    ...overrides,
  };
}

const deposit = operation({
  kind: "earn.deposit",
  intent: {
    kind: "earn.deposit",
    strategyId: "strategy",
    source: { walletId: "wallet" },
    amount: { mint: "usdc", value: "1" },
  },
});

const requested = operation({ resourceRef: { kind: "earn.withdrawal_request", id: "request" } });
/** A withdrawal still settling, its provider request last observed in this status. */
const requestedAs = (status: EarnVaultWithdrawalRequestStatus) => ({
  ...requested,
  result: requested.result && {
    ...requested.result,
    withdrawalRequest: { status, paymentCanStartAt: null, sharesRecoverableAfter: null },
  },
});

describe("providerRequestState", () => {
  const STATES = {
    creating: "waiting",
    pending: "waiting",
    fulfillable: "waiting",
    expired_cancelable: "ready",
    cancelling: "returning",
    closed_or_unknown: "checking",
    fulfilled: "checking",
    cancelled: "checking",
    failed: "checking",
  } as const satisfies Record<EarnVaultWithdrawalRequestStatus, ProviderRequestState>;

  it.each(EARN_VAULT_WITHDRAWAL_REQUEST_STATUSES)(
    "says where a %s request stands while its withdrawal settles",
    (status) => {
      const settling = requestedAs(status);
      expect(providerRequestState(settling)).toBe(STATES[status]);
      expect(providerRequestState({ ...settling, status: "completed" })).toBeUndefined();
    }
  );

  it("waits on a request SDP has not observed, and on none where the operation has none", () => {
    expect(providerRequestState(requested)).toBe("waiting");
    expect(providerRequestState(operation({}))).toBeUndefined();
    expect(providerRequestState(deposit)).toBeUndefined();
  });
});

describe("requestPastWaiting", () => {
  it("names none while what the route quoted stands", () => {
    expect(requestPastWaiting(requestedAs("pending"))).toBeUndefined();
    expect(requestPastWaiting(requestedAs("fulfillable"))).toBeUndefined();
    // Not observed yet, or no request at all: an instant exit, a deposit.
    expect(requestPastWaiting(requested)).toBeUndefined();
    expect(requestPastWaiting(operation({}))).toBeUndefined();
    expect(requestPastWaiting(deposit)).toBeUndefined();
  });

  it("names where the request stands once it can no longer be paid, or may have been", () => {
    expect(requestPastWaiting(requestedAs("expired_cancelable"))).toBe("ready");
    expect(requestPastWaiting(requestedAs("cancelling"))).toBe("returning");
    expect(requestPastWaiting(requestedAs("closed_or_unknown"))).toBe("checking");
    expect(requestPastWaiting(requestedAs("fulfilled"))).toBe("checking");
  });
});

describe("earnWithdrawalPositionIds", () => {
  it("names a withdrawal's intended and recorded positions, and nothing for a deposit", () => {
    expect(earnWithdrawalPositionIds(operation({}))).toEqual(["discovered", "recorded"]);
    expect(earnWithdrawalPositionIds(operation({ result: null }))).toEqual(["discovered"]);
    expect(earnWithdrawalPositionIds(deposit)).toEqual([]);
  });
});

describe("isWithdrawalPosition", () => {
  it("matches either position a withdrawal names, never a deposit's", () => {
    expect(isWithdrawalPosition(operation({}), "discovered")).toBe(true);
    expect(isWithdrawalPosition(operation({}), "recorded")).toBe(true);
    expect(isWithdrawalPosition(operation({}), "other")).toBe(false);
    expect(isWithdrawalPosition(deposit, "recorded")).toBe(false);
  });
});

describe("firstRecoverableWithdrawal", () => {
  it("finds the first withdrawal a provider request holds for a listed position", () => {
    const recovery = { positions: [{ id: "recorded" }] };
    const operations = [
      operation({ id: "direct", resourceRef: { kind: "earn.movement", id: "movement" } }),
      operation({ id: "escrow", resourceRef: { kind: "earn.withdrawal_request", id: "request" } }),
    ];
    expect(firstRecoverableWithdrawal(operations, recovery)?.id).toBe("escrow");
    expect(firstRecoverableWithdrawal(operations, undefined)).toBeUndefined();
    expect(firstRecoverableWithdrawal(undefined, recovery)).toBeUndefined();
    const unlisted = { positions: [{ id: "other" }] };
    expect(firstRecoverableWithdrawal(operations, unlisted)).toBeUndefined();
  });
});

describe("reviewRecoveryPosition", () => {
  const request = operation({ resourceRef: { kind: "earn.withdrawal_request", id: "request" } });
  const unpaid = operation({
    resourceRef: { kind: "earn.withdrawal_request", id: "request" },
    result: {
      positionId: "recorded",
      source: { walletId: "wallet" },
      signature: "signature",
      settledAmount: null,
      settlementOutcome: null,
      withdrawalRequest: {
        status: "expired_cancelable",
        paymentCanStartAt: "2026-11-05T00:00:00Z",
        sharesRecoverableAfter: "2026-11-12T00:00:00Z",
      },
    },
  });
  const held = { id: "recorded", closedAt: null };
  const none = { positions: [] };

  it("offers an escrowed position while its request is open, as the parent offers it", () => {
    expect(reviewRecoveryPosition(request, { positions: [held] }, undefined)).toBe(held);
  });

  it("offers a position still holding shares only once its request ended unpaid", () => {
    expect(reviewRecoveryPosition(request, none, [held])).toBeUndefined();
    expect(reviewRecoveryPosition(unpaid, none, [held])).toBe(held);
    const closed = { id: "recorded", closedAt: "2026-11-13T00:00:00Z" };
    expect(reviewRecoveryPosition(unpaid, none, [closed])).toBeUndefined();
    expect(reviewRecoveryPosition(unpaid, none, [{ id: "other", closedAt: null }])).toBeUndefined();
  });

  it("offers a viewer nothing", () => {
    expect(reviewRecoveryPosition(unpaid, undefined, [held])).toBeUndefined();
  });
});

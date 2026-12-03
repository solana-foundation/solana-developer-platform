import { describe, expect, it } from "vitest";
import type { EarnOperation } from "./core-operation";
import {
  isTransferVisible,
  laterRead,
  mergeOperations,
  requestedAmount,
  settledNotice,
  TRANSFER_STEP_COUNT,
  transferProgress,
  transferStatusLabel,
} from "./transfer";

function operation(overrides: Partial<EarnOperation> = {}): EarnOperation {
  return {
    id: "operation",
    kind: "earn.deposit",
    status: "prepared",
    intent: {
      kind: "earn.deposit",
      strategyId: "strategy",
      source: { ownerAddress: "owner" },
      amount: { mint: "usdc", value: "1.5" },
    },
    actionId: "action",
    version: 1,
    nextAction: null,
    terms: {
      expiresAt: null,
      estimate: null,
      minimum: null,
      fees: null,
      options: [],
    },
    resourceRef: null,
    result: null,
    canCancel: true,
    cancelRequestedAt: null,
    error: null,
    createdAt: "2026-12-02T12:00:00.000Z",
    updatedAt: "2026-12-02T12:00:00.000Z",
    ...overrides,
  };
}

describe("laterRead", () => {
  it("never moves a transfer backwards when an older read lands last", () => {
    const submitted = operation({
      status: "submitted",
      updatedAt: "2026-12-02T12:00:05.000Z",
    });
    const queued = operation({
      status: "queued",
      updatedAt: "2026-12-02T12:00:09.000Z",
    });
    expect(laterRead(submitted, queued)).toBe(submitted);
    expect(laterRead(queued, submitted)).toBe(submitted);
  });

  it("prefers the newer read within one status", () => {
    const first = operation({ version: 1 });
    const refreshed = operation({
      version: 2,
      updatedAt: "2026-12-02T12:00:01.000Z",
    });
    expect(laterRead(first, refreshed)).toBe(refreshed);
  });
});

describe("mergeOperations", () => {
  it("adds a page's own operations and keeps the newest first", () => {
    const listed = operation({
      id: "older",
      status: "completed",
      createdAt: "2026-12-01T12:00:00.000Z",
    });
    const fresh = operation({ id: "fresh", status: "queued" });
    expect(mergeOperations([listed], [fresh]).map((item) => item.id)).toEqual([
      "fresh",
      "older",
    ]);
  });

  it("replaces a listed operation with a later poll of it", () => {
    const listed = operation({ status: "queued" });
    const polled = operation({ status: "settling" });
    expect(mergeOperations([listed], [polled])).toEqual([polled]);
  });
});

describe("transferProgress", () => {
  it.each([
    ["prepared", 0],
    ["queued", 1],
    ["awaiting_signature", 1],
    ["submitted", 2],
    ["settling", 3],
  ] as const)("puts a %s transfer on step %i", (status, step) => {
    expect(transferProgress(operation({ status }))).toEqual({
      step,
      outcome: "pending",
    });
  });

  it("finishes every step once completed", () => {
    expect(transferProgress(operation({ status: "completed" }))).toEqual({
      step: TRANSFER_STEP_COUNT,
      outcome: "completed",
    });
  });

  it("fails on the step a signature says it reached", () => {
    expect(transferProgress(operation({ status: "failed" })).step).toBe(1);
    expect(
      transferProgress(
        operation({
          status: "failed",
          result: { positionId: "position", signature: "signature" },
        })
      ).step
    ).toBe(2);
  });
});

describe("transferStatusLabel", () => {
  it("names recovered shares and returned requests, not a payout", () => {
    expect(
      transferStatusLabel(
        operation({
          status: "completed",
          result: {
            positionId: "position",
            signature: "signature",
            settlementOutcome: "recovered",
          },
        })
      )
    ).toBe("Recovered");
    expect(
      transferStatusLabel(
        operation({
          status: "cancelled",
          resourceRef: { kind: "earn.withdrawal_request", id: "request" },
        })
      )
    ).toBe("Returned");
  });

  it("waits on a provider signature instead of claiming progress", () => {
    expect(
      transferStatusLabel(
        operation({
          status: "awaiting_signature",
          nextAction: {
            type: "sign_in_provider",
            provider: "fireblocks",
            providerTransactionId: "proposal",
            instructions: "Sign in Fireblocks",
            handoffUrl: null,
          },
        })
      )
    ).toBe("Waiting for signature");
  });
});

describe("isTransferVisible", () => {
  it("shows a preparation only once the customer confirms it", () => {
    expect(isTransferVisible(operation(), false)).toBe(false);
    expect(isTransferVisible(operation(), true)).toBe(true);
  });

  it("hides a cancelled preparation but keeps a returned request", () => {
    expect(isTransferVisible(operation({ status: "cancelled" }), false)).toBe(
      false
    );
    expect(
      isTransferVisible(
        operation({
          status: "cancelled",
          resourceRef: { kind: "earn.withdrawal_request", id: "request" },
        }),
        false
      )
    ).toBe(true);
  });
});

describe("requestedAmount", () => {
  it("names a withdrawal by the token amount it pays out, not the shares it spends", () => {
    const withdrawal = operation({
      kind: "earn.withdraw",
      intent: {
        kind: "earn.withdraw",
        positionId: "position",
        amount: { kind: "token", mint: "usdc", value: "0.75" },
      },
      terms: {
        ...operation().terms,
        inputAmount: { mint: "shares", value: "0.7311" },
      },
    });
    expect(
      requestedAmount(withdrawal, (amount) => `${amount.value} ${amount.mint}`)
    ).toBe("0.75 usdc");
  });
});

describe("settledNotice", () => {
  const format = (amount: { mint: string; value: string }) =>
    `$${amount.value}`;

  it("names the verified settled amount, never the request", () => {
    const withdrawal = operation({
      kind: "earn.withdraw",
      intent: {
        kind: "earn.withdraw",
        positionId: "position",
        amount: { kind: "token", mint: "usdc", value: "10" },
      },
      status: "completed",
      result: {
        positionId: "position",
        signature: "signature",
        settledAmount: { mint: "usdc", value: "9.95" },
        settlementOutcome: "delivered",
      },
    });
    expect(settledNotice(withdrawal, format)).toEqual({
      tone: "success",
      title: "Moved $9.95 to checking",
    });
    expect(settledNotice(operation({ status: "completed" }), format)).toEqual({
      tone: "success",
      title: "Transfer to savings completed",
    });
  });

  it("never calls recovered shares money moved to checking", () => {
    const recovered = operation({
      kind: "earn.withdraw",
      status: "completed",
      result: {
        positionId: "position",
        signature: "signature",
        settledAmount: { mint: "shares", value: "3" },
        settlementOutcome: "recovered",
      },
    });
    expect(settledNotice(recovered, format)).toEqual({
      tone: "success",
      title: "Shares recovered",
    });
  });

  it("says nothing while a transfer still moves", () => {
    expect(settledNotice(operation({ status: "settling" }), format)).toBeNull();
  });
});

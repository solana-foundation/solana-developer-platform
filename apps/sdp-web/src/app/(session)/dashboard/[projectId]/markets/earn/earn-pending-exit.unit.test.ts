import {
  NON_MOVEMENT_OPERATION_STATUSES,
  OPERATION_STATUSES,
  type Operation,
  TERMINAL_OPERATION_STATUSES,
} from "@sdp/types/operations";
import { describe, expect, it } from "vitest";
import {
  testCancellation,
  testEarnOperation,
  testPendingWithdrawal,
  testUnpaidWithdrawal,
} from "@/test/earn-operations";
import {
  canCancelWithdrawal,
  cancellableWithdrawal,
  cancellationUnderWay,
  earnExitsUnderWay,
  isReadAheadOfFeed,
  pendingExitAmount,
  withPendingExit,
  withWithdrawalsTakenBack,
} from "./earn-pending-exit";

/** What the feed says is pending, by position. */
const pending = (operations: readonly Operation[]) =>
  Object.fromEntries(earnExitsUnderWay(operations)?.pending ?? []);

describe("canCancelWithdrawal", () => {
  it("offers Cancel for a pending withdrawal SDP says can be cancelled, whoever holds it", () => {
    expect(canCancelWithdrawal(testPendingWithdrawal())).toBe(true);
    expect(canCancelWithdrawal(testUnpaidWithdrawal())).toBe(true);
    // A queued request before it expires, and a provider order at any time, can't be.
    expect(canCancelWithdrawal(testPendingWithdrawal({}, "solver_queue"))).toBe(false);
    expect(canCancelWithdrawal(testPendingWithdrawal({}, "provider_order"))).toBe(false);
  });

  it("leaves what is still SDP's to send to the review that sent it", () => {
    expect(canCancelWithdrawal(testPendingWithdrawal({ status: "awaiting_signature" }))).toBe(
      false
    );
    expect(canCancelWithdrawal(testEarnOperation({ status: "prepared", canCancel: true }))).toBe(
      false
    );
  });

  it("takes back a position's newest withdrawal that can be cancelled", () => {
    const newest = testPendingWithdrawal({ id: "newest", canCancel: false });
    const older = testPendingWithdrawal({ id: "older" });
    const elsewhere = testPendingWithdrawal({
      id: "elsewhere",
      intent: { kind: "earn.withdraw", positionId: "position-2", amount: { kind: "all" } },
      result: null,
    });
    const feed = [elsewhere, newest, older];
    expect(cancellableWithdrawal("position-1", feed)?.id).toBe("older");
    expect(cancellableWithdrawal("position-3", feed)).toBeUndefined();
    expect(cancellableWithdrawal("position-1", undefined)).toBeUndefined();
  });
});

describe("cancellationUnderWay", () => {
  it("finds a redemption's cancellation by its position, from its submission until it ends", () => {
    const withdrawal = testPendingWithdrawal();
    const cancellation = testCancellation(withdrawal);
    expect(cancellationUnderWay(withdrawal, [cancellation, withdrawal])).toBe(cancellation);
    for (const status of [...NON_MOVEMENT_OPERATION_STATUSES, ...TERMINAL_OPERATION_STATUSES]) {
      const other = testCancellation(withdrawal, { status });
      expect(cancellationUnderWay(withdrawal, [other, withdrawal])).toBeUndefined();
    }
    expect(cancellationUnderWay(withdrawal, undefined)).toBeUndefined();
  });

  it("finds a queued request's cancellation by the request it names, not another's", () => {
    const first = testUnpaidWithdrawal({ id: "first" });
    const second = testUnpaidWithdrawal({
      id: "second",
      resourceRef: { kind: "earn.withdrawal_request", id: "request-2" },
    });
    const cancellation = testCancellation(second);
    const feed = [cancellation, second, first];
    expect(cancellationUnderWay(second, feed)).toBe(cancellation);
    expect(cancellationUnderWay(first, feed)).toBeUndefined();
  });
});

describe("withWithdrawalsTakenBack", () => {
  it("reads a withdrawal with the cancellation under way for it, once, and no other", () => {
    const withdrawal = testPendingWithdrawal();
    const cancellation = testCancellation(withdrawal);
    const feed = [cancellation, withdrawal, testEarnOperation()];
    const pair = [cancellation.id, withdrawal.id];
    expect(withWithdrawalsTakenBack([cancellation.id], feed)).toEqual(pair);
    expect(withWithdrawalsTakenBack(pair, feed)).toEqual(pair);
    expect(withWithdrawalsTakenBack(["deposit-1"], feed)).toEqual(["deposit-1"]);
    expect(withWithdrawalsTakenBack([cancellation.id], undefined)).toEqual([cancellation.id]);
    const ended = testCancellation(withdrawal, { status: "completed" });
    expect(withWithdrawalsTakenBack([ended.id], [ended, withdrawal])).toEqual([ended.id]);
  });
});

describe("earnExitsUnderWay", () => {
  it("counts the quote even when the displayed request rounds differently", () => {
    // Rounding can quote a hair under what was asked, which every list shows as asked.
    const asked = testPendingWithdrawal({
      id: "asked",
      intent: {
        kind: "earn.withdraw",
        positionId: "position-1",
        amount: { kind: "token", mint: "usdc", value: "25.5" },
      },
      terms: {
        ...testPendingWithdrawal().terms,
        estimate: { mint: "usdc", value: "25.499999" },
      },
    });
    expect(pending([asked, testPendingWithdrawal()])).toEqual({
      "position-1": { tokenValue: "125.499999" },
    });
    expect(earnExitsUnderWay(undefined)).toBeUndefined();
  });

  it("values a landed request at its observed amount and keeps the original quote", () => {
    const withdrawal = testUnpaidWithdrawal();
    if (!withdrawal.result) throw new Error("Missing withdrawal result");
    const estimate = { mint: "usdc", value: "9.9" };
    const observed = {
      ...withdrawal,
      terms: { ...withdrawal.terms, estimate },
      result: { ...withdrawal.result, requestAmount: { mint: "usdc", value: "9.8" } },
    };
    expect(pending([observed])).toEqual({ "position-1": { tokenValue: "9.8" } });
    expect(pendingExitAmount(observed)).toEqual(estimate);
  });

  it("values equivalent token and share requests at the same discounted quote", () => {
    const withdrawal = testUnpaidWithdrawal();
    const quote = { mint: "usdc", value: "99" };
    const terms = { ...withdrawal.terms, estimate: quote };
    const asked = { mint: "usdc", value: "100" };
    const token = testUnpaidWithdrawal({
      terms,
      intent: {
        kind: "earn.withdraw",
        positionId: "position-1",
        amount: { kind: "token", ...asked },
      },
    });
    const shares = testUnpaidWithdrawal({
      terms,
      intent: {
        kind: "earn.withdraw",
        positionId: "position-1",
        amount: { kind: "shares", value: "95" },
      },
    });
    expect(pendingExitAmount(token)).toMatchObject(asked);
    expect(pending([token])).toEqual({ "position-1": { tokenValue: "99" } });
    expect(pending([shares])).toEqual(pending([token]));
  });

  it("does not add an unresolved redemption to the tokens already in the wallet", () => {
    const withdrawal = testPendingWithdrawal({ canCancel: false });
    if (!withdrawal.result) throw new Error("Expected a redemption");
    const closed: Operation = {
      ...withdrawal,
      result: {
        ...withdrawal.result,
        withdrawalRequest: {
          status: "closed_or_unknown",
          paymentCanStartAt: null,
          sharesRecoverableAfter: null,
        },
      },
    };
    expect(pending([closed])).toEqual({ "position-1": {} });
    expect(canCancelWithdrawal(closed)).toBe(false);
  });

  it("counts a redemption asked in the strategy's own token at what it pays", () => {
    const redemption = testPendingWithdrawal({
      intent: {
        kind: "earn.withdraw",
        positionId: "position-1",
        amount: { kind: "intermediate", mint: "wylds", value: "100.000001" },
      },
    });
    expect(pendingExitAmount(redemption)).toEqual(redemption.terms.estimate);
    expect(pending([redemption])).toEqual({ "position-1": { tokenValue: "100" } });
  });

  it("states no amount for a position while its provider has yet to set any of them", () => {
    const ordered = testPendingWithdrawal({ id: "ordered" }, "provider_order");
    expect(pending([ordered])).toEqual({ "position-1": {} });
    // Counting only the amount that is set would leave the other out without a word.
    expect(pending([ordered, testPendingWithdrawal()])).toEqual({ "position-1": {} });
  });

  it("counts a withdrawal while it is being cancelled, and none paid, ended or unsent", () => {
    const withdrawal = testPendingWithdrawal();
    expect(pending([testCancellation(withdrawal), withdrawal])).toEqual({
      "position-1": { tokenValue: "100" },
    });
    for (const status of OPERATION_STATUSES) {
      expect(pending([testPendingWithdrawal({ status })])).toEqual(
        status === "settling" ? { "position-1": { tokenValue: "100" } } : {}
      );
    }
    // One that closed with an outcome SDP is still checking may already be paid.
    const checking = testUnpaidWithdrawal();
    const request = checking.result?.withdrawalRequest;
    if (!checking.result || !request) throw new Error("Expected the fixture's request");
    expect(
      pending([
        {
          ...checking,
          result: {
            ...checking.result,
            withdrawalRequest: { ...request, status: "closed_or_unknown" },
          },
        },
      ])
    ).toEqual({ "position-1": {} });
  });

  it("changes its key with what is under way, and not with an unrelated change", () => {
    const withdrawal = testPendingWithdrawal();
    const key = earnExitsUnderWay([withdrawal])?.key;
    expect(earnExitsUnderWay([testEarnOperation(), { ...withdrawal, version: 2 }])?.key).toBe(key);
    expect(earnExitsUnderWay([{ ...withdrawal, status: "submitted" }])?.key).not.toBe(key);
    expect(earnExitsUnderWay([testCancellation(withdrawal), withdrawal])?.key).not.toBe(key);
  });
});

describe("withPendingExit", () => {
  const position = { id: "position-1", shares: "0" };

  it("keeps the answer a read began under, not a later one", () => {
    const read = withPendingExit(position, earnExitsUnderWay([testPendingWithdrawal()]));
    expect(read).toEqual({ ...position, pendingExit: { tokenValue: "100" } });
    expect(withPendingExit(read, earnExitsUnderWay([]))).toBe(read);
  });

  it("says nothing is pending only once the feed has answered", () => {
    expect(withPendingExit(position, undefined)).toBe(position);
    expect(withPendingExit(position, earnExitsUnderWay([]))).toEqual({
      ...position,
      pendingExit: null,
    });
  });
});

describe("isReadAheadOfFeed", () => {
  const holding = (shares: string, intermediate?: string) => ({
    id: "position-1",
    shares,
    parIntermediate:
      intermediate === undefined
        ? undefined
        : { mint: "wylds", amount: intermediate, withdrawableAmount: "0", tokenValue: "0" },
  });

  it("holds a balance that fell before the feed said its withdrawal landed", () => {
    const sending = earnExitsUnderWay([testPendingWithdrawal({ status: "submitted" })]);
    expect(isReadAheadOfFeed(holding("0"), holding("95"), sending)).toBe(true);
    expect(isReadAheadOfFeed(holding("95"), holding("95"), sending)).toBe(false);
    expect(isReadAheadOfFeed(holding("120"), holding("95"), sending)).toBe(false);
    // Once the feed has it pending, the lower balance is right.
    const landed = earnExitsUnderWay([testPendingWithdrawal()]);
    expect(isReadAheadOfFeed(holding("0"), holding("95"), landed)).toBe(false);
  });

  it("holds a balance that rose before the feed said its cancellation finished", () => {
    const withdrawal = testPendingWithdrawal();
    const returning = earnExitsUnderWay([testCancellation(withdrawal), withdrawal]);
    // A cancelled redemption comes back as its intermediate, not as shares.
    expect(isReadAheadOfFeed(holding("0", "100"), holding("0"), returning)).toBe(true);
    expect(isReadAheadOfFeed(holding("0"), holding("0"), returning)).toBe(false);
  });

  it("holds nothing without a withdrawal under way, or a figure to compare", () => {
    expect(isReadAheadOfFeed(holding("0"), holding("95"), earnExitsUnderWay([]))).toBe(false);
    expect(isReadAheadOfFeed(holding("0"), holding("95"), undefined)).toBe(false);
    const sending = earnExitsUnderWay([testPendingWithdrawal({ status: "submitted" })]);
    const unread = { ...holding("0"), shares: undefined };
    expect(isReadAheadOfFeed(unread, holding("95"), sending)).toBe(false);
  });
});

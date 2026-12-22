// @vitest-environment jsdom

import type { Operation } from "@sdp/types/operations";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { testCancellation, testEarnOperation, testPendingWithdrawal } from "@/test/earn-operations";
import {
  announceEarnSubmission,
  type EarnSubmission,
  earnSubmissionsForTest,
  endEarnSubmission,
  markEarnSubmissionMoving,
  resetEarnSubmissionsForTest,
  useEarnSubmissionsMoving,
} from "./earn-submissions";

afterEach(() => resetEarnSubmissionsForTest());

const names = { strategy: "Steakhouse USDC", provider: "kamino", wallet: "Treasury" };

function submission(operation: Operation, moving = true): EarnSubmission {
  return { projectId: "prj_test_sandbox", operation, names, moving };
}

// The fixture's deposit goes into strategy-kamino.
const deposit = () => testEarnOperation({ id: "deposit-1", status: "submitted" });
const withdrawal = () =>
  testEarnOperation({
    id: "withdrawal-1",
    kind: "earn.withdraw",
    status: "submitted",
    intent: { kind: "earn.withdraw", positionId: "position-1", amount: { kind: "all" } },
  });

/** Nothing this tab submitted is moving. */
const idle = { cancel: false, deposit: false, withdraw: false, redeem: false };

describe("Earn submissions", () => {
  it("follows each operation once, however often a section announces it", () => {
    announceEarnSubmission(submission(deposit()));
    announceEarnSubmission(submission(deposit(), false));
    expect(earnSubmissionsForTest()).toEqual([submission(deposit())]);
    endEarnSubmission("deposit-1");
    expect(earnSubmissionsForTest()).toEqual([]);
  });

  it("names a deposit by its strategy and a withdrawal by its position, while SDP moves them", () => {
    const { result } = renderHook(() =>
      useEarnSubmissionsMoving("strategy-kamino", new Set(["position-1"]))
    );
    expect(result.current).toEqual(idle);

    act(() => announceEarnSubmission(submission(deposit())));
    expect(result.current).toEqual({ ...idle, deposit: true });

    act(() => announceEarnSubmission(submission(withdrawal())));
    expect(result.current).toEqual({ ...idle, deposit: true, withdraw: true });

    act(() => markEarnSubmissionMoving("deposit-1", false));
    expect(result.current).toEqual({ ...idle, withdraw: true });

    act(() => endEarnSubmission("withdrawal-1"));
    expect(result.current).toEqual(idle);

    // A cancellation is Cancel's work, though it is a withdrawal of the same position.
    act(() => announceEarnSubmission(submission(testCancellation(testPendingWithdrawal()))));
    expect(result.current).toEqual({ ...idle, cancel: true });
  });

  it("leaves another strategy's verbs alone", () => {
    announceEarnSubmission(submission(deposit()));
    announceEarnSubmission(submission(withdrawal()));
    const { result } = renderHook(() =>
      useEarnSubmissionsMoving("strategy-steakhouse", new Set(["position-2"]))
    );
    expect(result.current).toEqual(idle);
  });
});

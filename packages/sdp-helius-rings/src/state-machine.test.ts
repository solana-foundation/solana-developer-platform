import { describe, expect, it } from "vitest";
import { failEdgeFor, nextState, TRANSITIONS, type TransitionGuard } from "./state-machine";
import type { OperationState } from "./types";

const TERMINAL_STATES: OperationState[] = ["completed", "failed"];
const NON_TERMINAL_WITHOUT_FAIL_EDGE: OperationState[] = ["draft", "preparing"];

describe("nextState", () => {
  it("advances draft to preparing without a guard", () => {
    expect(nextState("draft")).toBe("preparing");
    expect(nextState("draft", undefined)).toBe("preparing");
  });

  it("advances every guarded transition when the guard matches", () => {
    // Each landing is pinned literally: reading the expectation back from the
    // matched TRANSITIONS row would make this check self-confirming, since
    // nextState returns the `to` of the row it just matched.
    expect(nextState("preparing", "prepared")).toBe("proving");
    expect(nextState("proving", "proof_received")).toBe("ready_to_sign");
    expect(nextState("ready_to_sign", "signed")).toBe("submitted");
    expect(nextState("submitted", "submitted")).toBe("indexing");
    expect(nextState("indexing", "indexed")).toBe("completed");
    // The table holds exactly these guarded rows, so a new or edited landing
    // or fail edge cannot appear without updating the pins above.
    expect(TRANSITIONS.filter((transition) => transition.guard)).toEqual([
      { from: "preparing", to: "proving", guard: "prepared" },
      {
        from: "proving",
        to: "ready_to_sign",
        guard: "proof_received",
        onFail: { code: "proof_failed", retryable: true },
      },
      {
        from: "ready_to_sign",
        to: "submitted",
        guard: "signed",
        onFail: { code: "signer_failed", retryable: true },
      },
      {
        from: "submitted",
        to: "indexing",
        guard: "submitted",
        onFail: { code: "submit_failed", retryable: true },
      },
      {
        from: "indexing",
        to: "completed",
        guard: "indexed",
        onFail: { code: "indexing_timeout", retryable: true },
      },
    ]);
  });

  it("returns null for an unmatched guard on a guarded transition", () => {
    expect(nextState("preparing")).toBeNull();
    expect(nextState("preparing", "signed")).toBeNull();
    expect(nextState("proving", "prepared")).toBeNull();
  });

  it("returns null for illegal transitions", () => {
    expect(nextState("draft", "signed" as TransitionGuard)).toBeNull();
    expect(nextState("proving", "approved" as TransitionGuard)).toBeNull();
    expect(nextState("ready_to_sign", "prepared")).toBeNull();
  });

  it("returns null from every terminal state", () => {
    for (const state of TERMINAL_STATES) {
      expect(nextState(state)).toBeNull();
      expect(nextState(state, "signed")).toBeNull();
    }
  });

  it("moves preparing straight to proving; there is no hold state in between", () => {
    expect(nextState("preparing", "prepared")).toBe("proving");
  });
});

describe("failEdgeFor", () => {
  it("returns the retryable-flag correctly for each defined fail edge", () => {
    expect(failEdgeFor("proving")).toEqual({ code: "proof_failed", retryable: true });
    expect(failEdgeFor("ready_to_sign")).toEqual({ code: "signer_failed", retryable: true });
    expect(failEdgeFor("submitted")).toEqual({ code: "submit_failed", retryable: true });
    expect(failEdgeFor("indexing")).toEqual({ code: "indexing_timeout", retryable: true });
  });

  it("returns null from terminal states and from draft", () => {
    for (const state of [...TERMINAL_STATES, ...NON_TERMINAL_WITHOUT_FAIL_EDGE]) {
      expect(failEdgeFor(state)).toBeNull();
    }
  });
});

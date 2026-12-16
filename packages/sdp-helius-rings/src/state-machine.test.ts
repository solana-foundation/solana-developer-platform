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
    // Hand-written from the spec, NOT read back out of TRANSITIONS: deriving
    // expectations from the table under test can never fail it. A wrong `to`
    // or `guard` inside TRANSITIONS fails here.
    const expected: ReadonlyArray<[OperationState, TransitionGuard, OperationState]> = [
      ["preparing", "prepared", "proving"],
      ["proving", "proof_received", "ready_to_sign"],
      ["ready_to_sign", "signed", "submitted"],
      ["submitted", "submitted", "indexing"],
      ["indexing", "indexed", "completed"],
    ];
    for (const [from, guard, to] of expected) {
      expect(nextState(from, guard)).toBe(to);
    }

    // Keep the pin above in sync: every guarded transition in the table must
    // be covered by it, so a newly added one cannot skip the spec.
    const pinned = new Set(expected.map(([from, guard]) => `${from}:${guard}`));
    for (const transition of TRANSITIONS) {
      if (transition.guard) {
        expect(pinned.has(`${transition.from}:${transition.guard}`)).toBe(true);
      }
    }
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

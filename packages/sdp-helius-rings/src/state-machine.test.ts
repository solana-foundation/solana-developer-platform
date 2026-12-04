import { describe, expect, it } from "vitest";
import { failEdgeFor, nextState, TRANSITIONS, type TransitionGuard } from "./state-machine";
import type { OperationState } from "./types";

const TERMINAL_STATES: OperationState[] = ["completed", "failed"];
const NON_TERMINAL_WITHOUT_FAIL_EDGE: OperationState[] = ["draft", "preparing"];

/** Every guarded landing, spelled out so a rewritten table cannot pass against itself. */
const GUARDED_LANDINGS: ReadonlyArray<readonly [OperationState, TransitionGuard, OperationState]> =
  [
    ["preparing", "prepared", "proving"],
    ["proving", "proof_received", "ready_to_sign"],
    ["ready_to_sign", "signed", "submitted"],
    ["submitted", "submitted", "indexing"],
    ["indexing", "indexed", "completed"],
  ];

describe("nextState", () => {
  it("advances draft to preparing without a guard", () => {
    expect(nextState("draft")).toBe("preparing");
    expect(nextState("draft", undefined)).toBe("preparing");
  });

  it("advances every guarded transition when the guard matches", () => {
    // Spelled out on purpose: a table edit that rewrites a guarded landing
    // must fail here, not pass by comparing the table to itself.
    for (const [from, guard, to] of GUARDED_LANDINGS) {
      expect(nextState(from, guard)).toBe(to);
    }
    // Coverage floor: every guarded table entry is spelled out above, so a
    // newly added guard fails here until its landing joins the list.
    const table = new Set(TRANSITIONS.filter((t) => t.guard).map((t) => `${t.from}:${t.guard}`));
    const spelled = new Set(GUARDED_LANDINGS.map(([from, guard]) => `${from}:${guard}`));
    expect([...table].filter((entry) => !spelled.has(entry))).toEqual([]);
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

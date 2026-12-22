import type { Operation } from "@sdp/types/operations";
import { describe, expect, it } from "vitest";
import { testEarnOperation } from "@/test/earn-operations";
import {
  type EarnMovementQuery,
  earnMovementReads,
  isEarnMovementQueryActive,
  matchesEarnMovementHistory,
  matchesEarnMovementQuery,
} from "./earn-movement-list";
import { type EarnMovement, isEarnMovement } from "./earn-movement-status";

const query = (changes: Partial<EarnMovementQuery> = {}): EarnMovementQuery => ({
  search: "",
  ...changes,
});

/** An operation the list counts, narrowed by the same guard the list uses. */
function movement(changes: Partial<Operation> = {}): EarnMovement {
  const operation = testEarnOperation(changes);
  if (!isEarnMovement(operation)) throw new Error(`A ${operation.status} operation is no movement`);
  return operation;
}

/** A withdrawal SDP has not recorded a movement for, so it names no strategy itself. */
const unrecordedExit = (changes: Partial<Operation> = {}) =>
  movement({
    id: "exit",
    kind: "earn.withdraw",
    status: "settling",
    intent: { kind: "earn.withdraw", positionId: "position", amount: { kind: "all" } },
    ...changes,
  });

describe("earnMovementReads", () => {
  it("reads nothing beyond the feed without a filter, or for search alone", () => {
    expect(earnMovementReads(query())).toEqual({ history: null, active: null, never: false });
    expect(earnMovementReads(query({ search: "treasury" }))).toEqual({
      history: null,
      active: null,
      never: false,
    });
  });

  it("answers an in-flight word from the feed's active set, which is whole", () => {
    expect(earnMovementReads(query({ word: "withdrawing" }))).toEqual({
      history: null,
      active: null,
      never: false,
    });
    for (const word of [
      "depositPending",
      "withdrawalPending",
      "withdrawalExpired",
      "cancelling",
    ] as const) {
      expect(earnMovementReads(query({ word })).history).toBeNull();
    }
    // A strategy still needs the API to say which active work is its own.
    expect(earnMovementReads(query({ word: "depositing", strategyId: "strategy" }))).toEqual({
      history: null,
      active: { kind: "earn.deposit", strategyId: "strategy" },
      never: false,
    });
  });

  it.each<[EarnMovementQuery["word"], Operation["kind"] | undefined, string]>([
    ["deposited", "earn.deposit", "completed"],
    ["depositFailed", "earn.deposit", "failed"],
    ["expired", undefined, "failed"],
    ["withdrawn", "earn.withdraw", "completed"],
    ["withdrawalFailed", "earn.withdraw", "failed"],
    ["cancelled", undefined, "cancelled"],
  ])("reads %s history from the stored status it shares", (word, kind, status) => {
    expect(earnMovementReads(query({ word }))).toEqual({
      history: { kind, status, strategyId: undefined, word },
      active: null,
      never: false,
    });
  });

  it("reads a direction's or a strategy's movements, active work included", () => {
    expect(earnMovementReads(query({ kind: "earn.withdraw" })).history).toEqual({
      kind: "earn.withdraw",
      status: "movement",
      strategyId: undefined,
      word: undefined,
    });
    expect(earnMovementReads(query({ strategyId: "strategy" }))).toEqual({
      history: { kind: undefined, status: "movement", strategyId: "strategy", word: undefined },
      active: { kind: undefined, strategyId: "strategy" },
      never: false,
    });
  });

  it("reads nothing for a direction its word contradicts", () => {
    expect(earnMovementReads(query({ kind: "earn.deposit", word: "withdrawn" }))).toEqual({
      history: null,
      active: null,
      never: true,
    });
  });
});

describe("matchesEarnMovementQuery", () => {
  const context = (ids: string[] = [], text = "") => ({
    strategyIds: new Set(ids),
    searchText: () => text,
  });

  it("matches the word a row reads now, not the stored status a read matched", () => {
    const landed = movement({ status: "completed" });
    expect(matchesEarnMovementQuery(landed, query({ word: "deposited" }), context())).toBe(true);
    expect(matchesEarnMovementQuery(landed, query({ word: "depositing" }), context())).toBe(false);
    expect(matchesEarnMovementHistory(landed, { kind: "earn.withdraw" })).toBe(false);
  });

  it("places a row in a strategy by the strategy it names, else by the API's reads", () => {
    const deposit = movement();
    expect(
      matchesEarnMovementQuery(deposit, query({ strategyId: "strategy-kamino" }), context())
    ).toBe(true);
    expect(matchesEarnMovementQuery(deposit, query({ strategyId: "other" }), context())).toBe(
      false
    );
    const exit = unrecordedExit();
    expect(matchesEarnMovementQuery(exit, query({ strategyId: "strategy" }), context())).toBe(
      false
    );
    expect(
      matchesEarnMovementQuery(exit, query({ strategyId: "strategy" }), context(["exit"]))
    ).toBe(true);
  });

  it("searches what the row shows, ignoring case and surrounding space", () => {
    const deposit = movement();
    const shown = context([], "Deposit Deposited Treasury USDC Treasury wallet");
    expect(matchesEarnMovementQuery(deposit, query({ search: "  treasury usdc " }), shown)).toBe(
      true
    );
    expect(matchesEarnMovementQuery(deposit, query({ search: "reserve" }), shown)).toBe(false);
  });
});

describe("isEarnMovementQueryActive", () => {
  it("counts any filter or a search with words in it", () => {
    expect(isEarnMovementQueryActive(query())).toBe(false);
    expect(isEarnMovementQueryActive(query({ search: "   " }))).toBe(false);
    expect(isEarnMovementQueryActive(query({ search: "a" }))).toBe(true);
    expect(isEarnMovementQueryActive(query({ kind: "earn.deposit" }))).toBe(true);
    expect(isEarnMovementQueryActive(query({ word: "expired" }))).toBe(true);
    expect(isEarnMovementQueryActive(query({ strategyId: "strategy" }))).toBe(true);
  });
});

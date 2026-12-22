import type { Operation, OperationSource } from "@sdp/types/operations";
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

const query = (changes: EarnMovementQuery = {}): EarnMovementQuery => changes;

const TREASURY = { walletId: "cwlt_treasury" };
const CUSTOMER = { ownerAddress: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM" };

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
  it("reads nothing beyond the feed without a filter", () => {
    expect(earnMovementReads(query())).toEqual({ history: null, active: null, never: false });
  });

  it("answers an in-flight word from the feed's active set, which is whole", () => {
    expect(earnMovementReads(query({ word: "withdrawing" }))).toEqual({
      history: null,
      active: null,
      never: false,
    });
    // A strategy or wallet still needs the API to say which active work is its own.
    expect(earnMovementReads(query({ word: "depositing", strategyId: "strategy" }))).toEqual({
      history: null,
      active: { kind: "earn.deposit", strategyId: "strategy" },
      never: false,
    });
    expect(earnMovementReads(query({ word: "withdrawing", wallet: TREASURY }))).toEqual({
      history: null,
      active: { kind: "earn.withdraw", ...TREASURY },
      never: false,
    });
  });

  it.each<[EarnMovementQuery["word"], Operation["kind"] | undefined, string]>([
    ["deposited", "earn.deposit", "completed"],
    ["depositFailed", "earn.deposit", "failed"],
    ["expired", undefined, "failed"],
    ["withdrawn", "earn.withdraw", "completed"],
    ["recovered", "earn.withdraw", "completed"],
    ["withdrawalFailed", "earn.withdraw", "failed"],
    ["sharesReturned", "earn.withdraw", "cancelled"],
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

  it("asks the API for a wallet's movements, active work included, beside any other filter", () => {
    expect(earnMovementReads(query({ wallet: TREASURY }))).toEqual({
      history: { ...TREASURY, status: "movement" },
      active: TREASURY,
      never: false,
    });
    expect(
      earnMovementReads(query({ wallet: TREASURY, strategyId: "strategy", word: "deposited" }))
    ).toEqual({
      history: {
        ...TREASURY,
        kind: "earn.deposit",
        strategyId: "strategy",
        status: "completed",
        word: "deposited",
      },
      active: { ...TREASURY, kind: "earn.deposit", strategyId: "strategy" },
      never: false,
    });
  });

  it("asks for a customer's wallet by its address, from the scope's own history alone", () => {
    for (const scope of ["customers", "all"] as const) {
      expect(earnMovementReads(query({ wallet: CUSTOMER }), scope)).toEqual({
        history: { scope, ...CUSTOMER, status: "movement" },
        active: null,
        never: false,
      });
    }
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
  const listed = (...ids: string[]): ReadonlySet<string> => new Set(ids);

  it("matches the word a row reads now, not the stored status a read matched", () => {
    const landed = movement({ status: "completed" });
    expect(matchesEarnMovementQuery(landed, query({ word: "deposited" }), listed())).toBe(true);
    // Whatever a read listed, the row's own word decides.
    expect(matchesEarnMovementQuery(landed, query({ word: "depositing" }), listed(landed.id))).toBe(
      false
    );
    expect(matchesEarnMovementHistory(landed, { kind: "earn.withdraw" })).toBe(false);
  });

  it("places a row in a strategy by the strategy it names, else by the API's reads", () => {
    const deposit = movement();
    expect(
      matchesEarnMovementQuery(deposit, query({ strategyId: "strategy-kamino" }), listed())
    ).toBe(true);
    expect(matchesEarnMovementQuery(deposit, query({ strategyId: "other" }), listed())).toBe(false);
    const exit = unrecordedExit();
    expect(matchesEarnMovementQuery(exit, query({ strategyId: "strategy" }), listed())).toBe(false);
    expect(matchesEarnMovementQuery(exit, query({ strategyId: "strategy" }), listed("exit"))).toBe(
      true
    );
  });

  it("places a row in a wallet by the wallet it names, else by the API's reads", () => {
    const from = (source: OperationSource) =>
      movement({
        intent: {
          kind: "earn.deposit",
          strategyId: "strategy",
          source,
          amount: { mint: "mint", value: "1" },
        },
      });
    const inTreasury = query({ wallet: TREASURY });
    expect(matchesEarnMovementQuery(from(TREASURY), inTreasury, listed())).toBe(true);
    expect(matchesEarnMovementQuery(from({ walletId: "cwlt_ops" }), inTreasury, listed())).toBe(
      false
    );
    expect(matchesEarnMovementQuery(from(CUSTOMER), inTreasury, listed())).toBe(false);
    expect(matchesEarnMovementQuery(from(CUSTOMER), query({ wallet: CUSTOMER }), listed())).toBe(
      true
    );
    for (const other of [
      TREASURY,
      { ownerAddress: "HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH" },
    ]) {
      expect(matchesEarnMovementQuery(from(other), query({ wallet: CUSTOMER }), listed())).toBe(
        false
      );
    }
    expect(matchesEarnMovementQuery(unrecordedExit(), inTreasury, listed())).toBe(false);
    expect(matchesEarnMovementQuery(unrecordedExit(), inTreasury, listed("exit"))).toBe(true);
  });

  it("asks the API about a strategy a recorded withdrawal leaves unnamed, whatever its wallet", () => {
    const recorded = unrecordedExit({
      result: {
        positionId: "position",
        source: TREASURY,
        signature: null,
        settledAmount: null,
        settlementOutcome: null,
      },
    });
    const both = query({ wallet: TREASURY, strategyId: "strategy" });
    expect(matchesEarnMovementQuery(recorded, query({ wallet: TREASURY }), listed())).toBe(true);
    expect(matchesEarnMovementQuery(recorded, both, listed())).toBe(false);
    expect(matchesEarnMovementQuery(recorded, both, listed("exit"))).toBe(true);
  });
});

describe("isEarnMovementQueryActive", () => {
  it("counts any filter", () => {
    expect(isEarnMovementQueryActive(query())).toBe(false);
    expect(isEarnMovementQueryActive(query({ wallet: undefined }))).toBe(false);
    expect(isEarnMovementQueryActive(query({ wallet: TREASURY }))).toBe(true);
    expect(isEarnMovementQueryActive(query({ kind: "earn.deposit" }))).toBe(true);
    expect(isEarnMovementQueryActive(query({ word: "expired" }))).toBe(true);
    expect(isEarnMovementQueryActive(query({ strategyId: "strategy" }))).toBe(true);
  });
});

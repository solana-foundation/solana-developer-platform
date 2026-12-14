import { describe, expect, it } from "vitest";
import { decideDefaultWithdrawalRoute } from "./withdrawal-route-selection";

/**
 * Spot checks beside the machine-checked contract (see the module header): the
 * decision's concrete answers for the plans the service builds. The universal
 * routing rule is what LemmaScript proves; these pin the shapes the caller sees.
 */

const prepared = (exitIndex: number, closed: number[]) => ({
  kind: "prepare",
  exitIndex,
  closedExitIndexes: closed,
});

describe("decideDefaultWithdrawalRoute", () => {
  it("prepares the first open exit, listing the closed ones it passed", () => {
    expect(decideDefaultWithdrawalRoute({ exitStatuses: ["open"], hasRecovery: false })).toEqual(
      prepared(0, [])
    );
    expect(
      decideDefaultWithdrawalRoute({
        exitStatuses: ["closed", "open", "closed"],
        hasRecovery: false,
      })
    ).toEqual(prepared(1, [0]));
  });

  it("never prepares while a recovery waits, and checks every exit is readable first", () => {
    expect(
      decideDefaultWithdrawalRoute({ exitStatuses: ["open", "closed"], hasRecovery: true })
    ).toEqual({ kind: "choose", closedExitIndexes: [] });
    expect(
      decideDefaultWithdrawalRoute({ exitStatuses: ["closed", "unreadable"], hasRecovery: true })
    ).toEqual({ kind: "unreadable", exitIndex: 1, closedExitIndexes: [] });
  });

  it("stops at an unreadable exit instead of passing it over, with its closed prefix", () => {
    expect(
      decideDefaultWithdrawalRoute({
        exitStatuses: ["closed", "unreadable", "open"],
        hasRecovery: false,
      })
    ).toEqual({ kind: "unreadable", exitIndex: 1, closedExitIndexes: [0] });
  });

  it("answers no_route only once every exit is closed", () => {
    expect(
      decideDefaultWithdrawalRoute({ exitStatuses: ["closed", "closed"], hasRecovery: false })
    ).toEqual({ kind: "no_route", closedExitIndexes: [0, 1] });
    expect(decideDefaultWithdrawalRoute({ exitStatuses: [], hasRecovery: false })).toEqual({
      kind: "no_route",
      closedExitIndexes: [],
    });
  });
});

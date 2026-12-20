import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { EARN_WITHDRAWAL_EXIT_ROUTE_IDS } from "@sdp/types/earn-withdrawal-routes";
import { propertyParameters } from "@/test/helpers/property";
import {
  decideWithdrawalRoute,
  type NamedRoute,
  type PlannedExitFacts,
  type WithdrawalRouteDecision,
} from "./withdrawal-route-selection";

/**
 * Runtime mirror of the properties formally verified in
 * `withdrawal-route-selection.ts` (LemmaScript, Dafny backend — see the `.md`
 * beside it). The prover checks them for all inputs; these run the same
 * guarantees through fast-check so a drift between the projections in
 * `selectStrategyWithdrawal` and the verified module is caught by the ordinary
 * suite too.
 */

const statusArb = fc.constantFrom("open", "closed", "unreadable") as fc.Arbitrary<
  PlannedExitFacts["status"]
>;
const reasonArb = fc.option(fc.constantFrom("The withdrawal queue is closed."), {
  nil: null,
}) as fc.Arbitrary<string | null>;
const exitRouteIdArb = fc.constantFrom(...EARN_WITHDRAWAL_EXIT_ROUTE_IDS);
const recoveryIdArb = fc.constantFrom(
  "recover_expired_escrow:r1",
  "recover_expired_escrow:r2",
  "release_current_redemption"
);

const exitsArb = fc
  .array(fc.record({ routeId: exitRouteIdArb, status: statusArb, reason: reasonArb }), {
    maxLength: 4,
  })
  .map((exits): PlannedExitFacts[] => exits);
const recoveryIdsArb = fc.array(recoveryIdArb, { maxLength: 3 });
const namedArb = fc.option(
  fc.oneof(
    fc.record({ purpose: fc.constant("exit"), id: exitRouteIdArb }),
    fc.record({ purpose: fc.constant("recovery"), id: recoveryIdArb })
  ),
  { nil: undefined }
) as fc.Arbitrary<NamedRoute | undefined>;

const decision = (
  exits: PlannedExitFacts[],
  recoveryIds: string[],
  named: NamedRoute | undefined
) => decideWithdrawalRoute(exits, recoveryIds, named ?? null);

describe("decideWithdrawalRoute — the routing rule ADR 0013 pins", () => {
  it("prepares an open exit, and in automatic mode only the first one", () => {
    fc.assert(
      fc.property(exitsArb, recoveryIdsArb, namedArb, (exits, recoveryIds, named) => {
        const result = decision(exits, recoveryIds, named);
        if (result.kind !== "prepareExit") return;
        expect(exits[result.exitIndex]?.status).toBe("open");
        if (named === undefined) {
          // SDP prepares the FIRST open exit: everything before it was closed, so
          // an outage (unreadable) never moves the pick onto a slower route.
          for (let before = 0; before < result.exitIndex; before++)
            expect(exits[before]?.status).toBe("closed");
        } else {
          // A caller-named route is honored exactly: the one named, never swapped.
          expect(exits[result.exitIndex]?.routeId).toBe(named.id);
        }
      }),
      propertyParameters()
    );
  });

  it("never steps over an unreadable exit onto a slower route, unprompted", () => {
    fc.assert(
      fc.property(exitsArb, recoveryIdsArb, (exits, recoveryIds) => {
        const result = decideWithdrawalRoute(exits, recoveryIds, null);
        if (result.kind !== "prepareExit") return;
        for (let i = 0; i < exits.length; i++)
          if (exits[i]?.status === "unreadable") expect(result.exitIndex).toBeLessThan(i);
      }),
      propertyParameters()
    );
  });

  it("never picks a recovery, or a named-route answer, on its own", () => {
    fc.assert(
      fc.property(exitsArb, recoveryIdsArb, (exits, recoveryIds) => {
        const result = decideWithdrawalRoute(exits, recoveryIds, null);
        expect(result.kind).not.toBe("prepareRecovery");
        expect(result.kind).not.toBe("refuseNamed");
        expect(result.kind).not.toBe("missingRoute");
        expect(result.kind).not.toBe("missingRecovery");
      }),
      propertyParameters()
    );
  });

  it("honors a named exit exactly, closed exits answered with their own reason", () => {
    fc.assert(
      fc.property(exitsArb, (exits) => {
        for (const exit of exits) {
          const result = decision(exits, [], { purpose: "exit", id: exit.routeId });
          if (result.kind === "prepareExit") {
            expect(exits[result.exitIndex]?.routeId).toBe(exit.routeId);
          } else if (result.kind === "refuseNamed") {
            const closed = exits.find((e) => e.routeId === exit.routeId);
            expect(closed?.status).toBe("closed");
            expect(result.reason).toBe(closed?.reason ?? null);
          }
        }
      }),
      propertyParameters()
    );
  });

  it("offers recoveries to choose, and only when no exit is unreadable", () => {
    fc.assert(
      fc.property(exitsArb, recoveryIdsArb, (exits, recoveryIds) => {
        const result = decideWithdrawalRoute(exits, recoveryIds, null);
        if (result.kind !== "choose") return;
        expect(recoveryIds.length).toBeGreaterThan(0);
        expect(exits.some((exit) => exit.status === "unreadable")).toBe(false);
      }),
      propertyParameters()
    );
  });

  it("refuses automatically only when every exit is closed", () => {
    fc.assert(
      fc.property(exitsArb, (exits) => {
        const result = decideWithdrawalRoute(exits, [], null);
        if (result.kind !== "refuseAuto") return;
        expect(exits.every((exit) => exit.status === "closed")).toBe(true);
        expect(result.toLog).toHaveLength(exits.length);
      }),
      propertyParameters()
    );
  });

  it("logs exactly the closed exits it passed over, in plan order", () => {
    fc.assert(
      fc.property(exitsArb, recoveryIdsArb, (exits, recoveryIds) => {
        const result = decideWithdrawalRoute(exits, recoveryIds, null);
        const kindsWithLog = ["prepareExit", "unreadable", "refuseAuto"];
        if (!kindsWithLog.includes(result.kind)) {
          expect(result.toLog).toHaveLength(0);
          return;
        }
        const stop =
          result.kind === "refuseAuto"
            ? exits.length
            : result.kind === "prepareExit" || result.kind === "unreadable"
              ? result.exitIndex
              : exits.length;
        const closed = exits
          .map((exit, index) => ({ exit, index }))
          .filter(({ exit, index }) => index < stop && exit.status === "closed");
        expect(result.toLog.map((passed) => passed.exitIndex)).toEqual(
          closed.map(({ index }) => index)
        );
        for (const passed of result.toLog) {
          const source = exits[passed.exitIndex];
          expect(source?.status).toBe("closed");
          expect(passed.routeId).toBe(source?.routeId);
          expect(passed.reason).toBe(source?.reason ?? null);
        }
      }),
      propertyParameters()
    );
  });
});

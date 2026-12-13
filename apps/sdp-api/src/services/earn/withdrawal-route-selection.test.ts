import { describe, expect, it } from "vitest";
import {
  decideAutoWithdrawalRoute,
  NO_OPEN_ROUTE,
  prepareChoiceFor,
  type WithdrawalRouteChoice,
  type WithdrawalRouteExit,
  type WithdrawalRouteExitOutcome,
  type WithdrawalRoutePlan,
} from "./withdrawal-route-selection";

/**
 * Hand-built plans over the pure decision core. These pin the routing rule's
 * shape end to end — in particular the menu's remaining entries, which the
 * formal verification states as tested rather than proven (see the module
 * header and `docs/verification/earn-withdrawal-route-selection.md`).
 */

const option = (id: string) => ({ id });
const choice = (id: string, kind?: string): WithdrawalRouteChoice => ({
  id,
  kind: (kind ?? (id.startsWith("recover_") || id.startsWith("release_") ? "recovery" : "direct")) as
    WithdrawalRouteChoice["kind"],
  option: option(`${id}-option`),
});
const exit = (routeId: string, outcome: WithdrawalRouteExitOutcome): WithdrawalRouteExit => ({
  route: { id: routeId },
  outcome,
});
const open = (choiceId: string, kind?: string): WithdrawalRouteExitOutcome => ({
  status: "open",
  choice: choice(choiceId, kind),
});
const closed = (reason: string | null = null): WithdrawalRouteExitOutcome => ({
  status: "closed",
  reason,
});
const unreadable: WithdrawalRouteExitOutcome = { status: "unreadable" };
const plan = (
  exits: readonly WithdrawalRouteExit[],
  recoveries: readonly WithdrawalRouteChoice[] = []
): WithdrawalRoutePlan => ({ exits, recoveries });

describe("decideAutoWithdrawalRoute", () => {
  it("prepares the first open exit and logs the closed ones it passed over", () => {
    const routing = decideAutoWithdrawalRoute(
      plan([
        exit("direct", closed("Withdrawals are paused")),
        exit("provider_order", open("provider_order")),
        exit("solver_queue", open("solver_queue")),
      ])
    );
    expect(routing.status).toBe("prepare");
    if (routing.status !== "prepare") return;
    expect(routing.choice.id).toBe("provider_order");
    expect(routing.choice.kind).not.toBe("recovery");
    expect(routing.options[0]).toBe(routing.choice.option);
    expect(routing.closedBefore).toEqual([
      { routeId: "direct", reason: "Withdrawals are paused" },
    ]);
  });

  it("never passes over an unreadable exit for a slower one", () => {
    const routing = decideAutoWithdrawalRoute(
      plan([
        exit("direct", closed()),
        exit("provider_order", unreadable),
        exit("solver_queue", open("solver_queue")),
      ])
    );
    expect(routing.status).toBe("vaultUnavailable");
    if (routing.status !== "vaultUnavailable") return;
    expect(routing.exitIndex).toBe(1);
    expect(routing.closedBefore).toEqual([{ routeId: "direct", reason: null }]);
  });

  it("waits for the caller when a recovery is on record, listing open exits beside it", () => {
    const recoveries = [choice("recover_expired_escrow:1", "recovery")];
    const routing = decideAutoWithdrawalRoute(
      plan([exit("direct", closed()), exit("solver_queue", open("solver_queue"))], recoveries)
    );
    expect(routing.status).toBe("choose");
    if (routing.status !== "choose") return;
    expect(routing.options).toEqual([
      option("solver_queue-option"),
      ...recoveries.map((recovery) => recovery.option),
    ]);
    expect(routing.closedBefore).toEqual([]);
  });

  it("refuses only when every exit is closed, naming each route's own reason", () => {
    const routing = decideAutoWithdrawalRoute(
      plan([
        exit("direct", closed("Withdrawals are paused")),
        exit("provider_order", closed()),
        exit("solver_queue", closed("Below the queue minimum")),
      ])
    );
    expect(routing.status).toBe("refuse");
    if (routing.status !== "refuse") return;
    // A closed exit without its own reason adds nothing to the message.
    expect(routing.message).toBe(
      `${NO_OPEN_ROUTE}: Withdrawals are paused; Below the queue minimum`
    );
    expect(routing.closedBefore).toEqual([
      { routeId: "direct", reason: "Withdrawals are paused" },
      { routeId: "provider_order", reason: null },
      { routeId: "solver_queue", reason: "Below the queue minimum" },
    ]);
  });

  it("never prepares a recovery choice for the caller", () => {
    const routing = decideAutoWithdrawalRoute(
      plan(
        [exit("solver_queue", open("solver_queue"))],
        [choice("recover_expired_escrow:1", "recovery")]
      )
    );
    // A recovery on record means the caller chooses; SDP never picks one.
    expect(routing.status).toBe("choose");
  });
});

describe("prepareChoiceFor", () => {
  it("prepares a named exit with the other open exits listed beside it", () => {
    const routing = plan([
      exit("direct", closed("Withdrawals are paused")),
      exit("provider_order", open("provider_order")),
      exit("solver_queue", open("solver_queue")),
    ]);
    const prepared = prepareChoiceFor(routing, choice("provider_order"));
    expect(prepared.choice.id).toBe("provider_order");
    expect(prepared.options).toEqual([
      option("provider_order-option"),
      option("solver_queue-option"),
    ]);
  });

  it("reviews a recovery alone", () => {
    const routing = plan(
      [exit("solver_queue", open("solver_queue"))],
      [choice("recover_expired_escrow:1", "recovery")]
    );
    const prepared = prepareChoiceFor(routing, choice("recover_expired_escrow:1", "recovery"));
    expect(prepared.choice.id).toBe("recover_expired_escrow:1");
    expect(prepared.options).toEqual([option("recover_expired_escrow:1-option")]);
  });

  it("never lists a closed exit's option in the menu", () => {
    const routing = plan([
      exit("direct", open("direct")),
      exit("provider_order", closed("Below the redemption minimum")),
      exit("solver_queue", open("solver_queue")),
    ]);
    const prepared = prepareChoiceFor(routing, choice("direct"));
    expect(prepared.options.map((listed) => listed.id)).toEqual([
      "direct-option",
      "solver_queue-option",
    ]);
  });
});

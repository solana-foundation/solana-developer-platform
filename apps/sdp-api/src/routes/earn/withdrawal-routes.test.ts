import {
  EARN_WITHDRAWAL_EXIT_ROUTE_IDS,
  EARN_WITHDRAWAL_ROUTES,
  type EarnWithdrawalRoute,
  earnWithdrawalRouteOf,
  earnWithdrawalRouteRank,
} from "@sdp/types/earn-withdrawal-routes";
import {
  type OperationOption,
  operationSchema,
  preparedWithdrawalOption,
} from "@sdp/types/operations";
import { describe, expect, it } from "vitest";
import { EARN_OPERATION_EXAMPLES } from "@/openapi/schemas/earn-operation-examples";
import { prepareEarnWithdrawalSchema } from "@/routes/earn/core/schemas";

function option(id: string, mechanism?: string): OperationOption {
  const built: OperationOption = { id, label: id, settlement: "instant", estimatedSeconds: null };
  if (mechanism !== undefined) built.mechanism = mechanism;
  return built;
}

/** Where a route may sit: instant exits, then delayed exits, then recoveries. */
function tier(route: EarnWithdrawalRoute): number {
  switch (route.purpose) {
    case "exit":
      return route.settlement === "instant" ? 0 : 1;
    case "recovery":
      return 2;
    default: {
      const unknown: never = route;
      throw new Error(`Unknown route purpose: ${JSON.stringify(unknown)}`);
    }
  }
}

describe("the withdrawal route table", () => {
  it("lets a request name every exit, in SDP's order, and no recovery", () => {
    expect(EARN_WITHDRAWAL_EXIT_ROUTE_IDS).toEqual(
      EARN_WITHDRAWAL_ROUTES.filter((route) => route.purpose === "exit").map((route) => route.id)
    );
  });

  it("ranks every instant exit before any delayed one, and recoveries last", () => {
    const tiers = EARN_WITHDRAWAL_ROUTES.map(tier);
    expect(tiers).toEqual([...tiers].sort());
    expect(new Set(EARN_WITHDRAWAL_ROUTES.map((route) => route.id)).size).toBe(
      EARN_WITHDRAWAL_ROUTES.length
    );
    expect(earnWithdrawalRouteRank("direct")).toBe(0);
    expect(earnWithdrawalRouteRank("unknown")).toBe(Number.POSITIVE_INFINITY);
  });

  it.each([
    ["a route id", option("solver_queue"), "solver_queue"],
    ["its mechanism over an older id", option("direct", "provider_order"), "provider_order"],
    ["a parametrized id", option("solver_queue:25:120"), "solver_queue"],
    ["a recovery's id", option("recover_expired_escrow:request"), "recover_expired_escrow"],
  ])("reads %s", (_, read, expected) => {
    expect(earnWithdrawalRouteOf(read)?.id).toBe(expected);
  });

  it("reads no route from an id nothing declares", () => {
    expect(earnWithdrawalRouteOf(option("swap"))).toBeNull();
  });
});

describe("the option a prepared withdrawal takes", () => {
  const options = [option("direct"), option("solver_queue")];

  it("is the one terms.route names", () => {
    expect(preparedWithdrawalOption({ options, route: "solver_queue" })?.id).toBe("solver_queue");
    expect(preparedWithdrawalOption({ options, route: "provider_order" })).toBeNull();
  });

  it("is none while the withdrawal waits for a choice", () => {
    expect(preparedWithdrawalOption({ options, route: null })).toBeNull();
  });

  it("is an older operation's only option, and none among several", () => {
    expect(preparedWithdrawalOption({ options: [option("direct")] })?.id).toBe("direct");
    expect(preparedWithdrawalOption({ options })).toBeNull();
    expect(preparedWithdrawalOption({ options: [] })).toBeNull();
  });
});

describe("withdrawals a later revision prepares", () => {
  const example = EARN_OPERATION_EXAMPLES.withdraw;
  const { intent } = example;
  if (intent.kind !== "earn.withdraw") throw new Error("Expected a withdrawal example");

  it("parse with a route on the intent and the terms", () => {
    const parsed = operationSchema.parse({
      ...example,
      intent: { ...intent, route: "solver_queue" },
      terms: { ...example.terms, route: null },
    });
    expect(parsed.intent).toMatchObject({ kind: "earn.withdraw", route: "solver_queue" });
    expect(parsed.terms.route).toBeNull();
  });

  it("can't be requested with a route before preparation honors it", () => {
    const body = { positionId: intent.positionId, amount: { kind: "all" } };
    expect(prepareEarnWithdrawalSchema.safeParse(body).success).toBe(true);
    expect(prepareEarnWithdrawalSchema.safeParse({ ...body, route: "solver_queue" }).success).toBe(
      false
    );
  });
});

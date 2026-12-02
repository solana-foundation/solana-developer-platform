import {
  EARN_WITHDRAWAL_EXIT_ROUTE_IDS,
  EARN_WITHDRAWAL_ROUTES,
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

const option = (id: string, mechanism?: string): OperationOption => ({
  id,
  label: id,
  settlement: "instant",
  estimatedSeconds: null,
  ...(mechanism === undefined ? {} : { mechanism }),
});

describe("the withdrawal route table", () => {
  it("lets a request name every exit, in SDP's order, and no recovery", () => {
    expect(EARN_WITHDRAWAL_EXIT_ROUTE_IDS).toEqual(
      EARN_WITHDRAWAL_ROUTES.filter((route) => route.purpose === "exit").map((route) => route.id)
    );
  });

  it("ranks every instant exit before any delayed one, and recoveries last", () => {
    const purposes = EARN_WITHDRAWAL_ROUTES.map(({ purpose, settlement }) =>
      purpose === "recovery" ? 2 : settlement === "instant" ? 0 : 1
    );
    expect(purposes).toEqual([...purposes].sort());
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

describe("a withdrawal's route on the wire", () => {
  const example = EARN_OPERATION_EXAMPLES.withdraw;
  const { intent } = example;
  if (intent.kind !== "earn.withdraw") throw new Error("Expected a withdrawal example");
  const body = { positionId: intent.positionId, amount: { kind: "all" } };

  it("parses on the intent and the terms", () => {
    const parsed = operationSchema.parse({
      ...example,
      intent: { ...intent, route: "solver_queue" },
      terms: { ...example.terms, route: null },
    });
    expect(parsed.intent).toMatchObject({ kind: "earn.withdraw", route: "solver_queue" });
    expect(parsed.terms.route).toBeNull();
  });

  it.each(EARN_WITHDRAWAL_EXIT_ROUTE_IDS)("lets a request name the %s exit", (route) => {
    expect(prepareEarnWithdrawalSchema.safeParse({ ...body, route }).success).toBe(true);
  });

  it("never lets a request name a recovery up front", () => {
    for (const route of ["recover_expired_escrow", "release_current_redemption", "swap"])
      expect(prepareEarnWithdrawalSchema.safeParse({ ...body, route }).success).toBe(false);
  });
});

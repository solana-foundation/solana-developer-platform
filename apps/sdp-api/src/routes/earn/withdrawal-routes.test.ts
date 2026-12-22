import {
  EARN_WITHDRAWAL_EXIT_ROUTE_IDS,
  EARN_WITHDRAWAL_ROUTE_BY_ID,
  EARN_WITHDRAWAL_ROUTES,
  earnWithdrawalReturns,
  earnWithdrawalRouteOf,
  earnWithdrawalRouteRank,
  escrowRecoveryOptionId,
  requestIdOfOption,
} from "@sdp/types/earn-withdrawal-routes";
import {
  type OperationOption,
  operationSchema,
  preparedWithdrawalOption,
} from "@sdp/types/operations";
import { describe, expect, it } from "vitest";
import { EARN_OPERATION_EXAMPLES } from "@/openapi/schemas/earn-operation-examples";
import { prepareEarnWithdrawalSchema } from "@/routes/earn/core/schemas";

function option(id: string): OperationOption {
  return { id, label: id, settlement: "instant", estimatedSeconds: null };
}

const terms = { expiresAt: null, estimate: null, minimum: null, fees: null };

describe("the withdrawal route table", () => {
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
    [
      "its mechanism over an older id",
      { ...option("direct"), mechanism: "provider_order" },
      "provider_order",
    ],
    ["a parametrized id", option("solver_queue:25:120"), "solver_queue"],
    ["a recovery's id", option("recover_expired_escrow:request"), "recover_expired_escrow"],
  ])("reads %s", (_, read, expected) => {
    expect(earnWithdrawalRouteOf(read)?.id).toBe(expected);
  });

  it("reads no route from an id nothing declares", () => {
    expect(earnWithdrawalRouteOf(option("swap"))).toBeNull();
  });

  it.each([
    ["direct", null],
    ["provider_order", null],
    ["operator_redemption", "intermediate"],
    ["release_current_redemption", "intermediate"],
    ["solver_queue", "shares"],
    ["recover_expired_escrow", "shares"],
  ] as const)("says what cancelling %s gives back", (id, returned) => {
    expect(earnWithdrawalReturns(EARN_WITHDRAWAL_ROUTE_BY_ID[id])).toBe(returned);
  });

  it("names the request only on a queue cancellation's option", () => {
    const id = escrowRecoveryOptionId("request:1");
    expect(earnWithdrawalRouteOf(option(id))?.id).toBe("recover_expired_escrow");
    expect(requestIdOfOption(id)).toBe("request:1");
    expect(requestIdOfOption("release_current_redemption")).toBeNull();
  });
});

describe("the option a prepared withdrawal takes", () => {
  const options = [option("direct"), option("solver_queue")];

  it("is the one terms.selectedOptionId names", () => {
    expect(
      preparedWithdrawalOption({
        terms: { ...terms, options, selectedOptionId: "solver_queue" },
      })?.id
    ).toBe("solver_queue");
    expect(
      preparedWithdrawalOption({
        terms: { ...terms, options, selectedOptionId: "provider_order" },
      })
    ).toBeNull();
  });

  it("is an older operation's only option, and none among several", () => {
    const older = (held: OperationOption[]) =>
      preparedWithdrawalOption({ terms: { ...terms, options: held } });
    expect(older([option("direct")])?.id).toBe("direct");
    expect(older(options)).toBeNull();
    expect(older([])).toBeNull();
  });
});

describe("a withdrawal's route on the wire", () => {
  const example = EARN_OPERATION_EXAMPLES.withdraw;
  const { intent } = example;
  if (intent.kind !== "earn.withdraw") throw new Error("Expected a withdrawal example");
  const body = { positionId: intent.positionId, amount: { kind: "all" } };

  it("parses with a route on the intent and a selected option in the terms", () => {
    const parsed = operationSchema.parse({
      ...example,
      intent: { ...intent, route: "solver_queue" },
      terms: { ...example.terms, selectedOptionId: "solver_queue" },
    });
    expect(parsed.intent).toMatchObject({ kind: "earn.withdraw", route: "solver_queue" });
    expect(parsed.terms.selectedOptionId).toBe("solver_queue");
  });

  it("parses a queued option's discount and fill window", () => {
    const queued: OperationOption = {
      id: "solver_queue",
      label: "Queued withdrawal",
      settlement: "delayed",
      estimatedSeconds: 86_400,
      mechanism: "solver_queue",
      discountBps: 25,
      fillWindowSeconds: 259_200,
    };
    const parsed = operationSchema.parse({
      ...example,
      terms: { ...example.terms, options: [queued] },
    });
    expect(parsed.terms.options).toEqual([queued]);
  });

  it("reads a stored route this revision doesn't declare", () => {
    const parsed = operationSchema.parse({
      ...example,
      intent: { ...intent, route: "issuer_redemption" },
    });
    expect(parsed.intent).toMatchObject({ route: "issuer_redemption" });
  });

  it.each(EARN_WITHDRAWAL_EXIT_ROUTE_IDS)("lets a request name the %s exit", (route) => {
    expect(prepareEarnWithdrawalSchema.safeParse({ ...body, route }).success).toBe(true);
  });

  it("never lets a request name a recovery or an undeclared route up front", () => {
    for (const route of ["recover_expired_escrow", "release_current_redemption", "swap"])
      expect(prepareEarnWithdrawalSchema.safeParse({ ...body, route }).success).toBe(false);
  });

  it("still refuses keys a request doesn't take", () => {
    expect(prepareEarnWithdrawalSchema.safeParse({ ...body, destination: "x" }).success).toBe(
      false
    );
  });
});

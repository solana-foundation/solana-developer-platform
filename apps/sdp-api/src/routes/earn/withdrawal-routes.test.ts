import {
  type OperationNextAction,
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

const submit: OperationNextAction = { type: "submit" };
const terms = { expiresAt: null, estimate: null, minimum: null, fees: null };

describe("the option a prepared withdrawal takes", () => {
  const options = [option("direct"), option("solver_queue")];

  it("is the one terms.selectedOptionId names", () => {
    expect(
      preparedWithdrawalOption({
        nextAction: submit,
        terms: { ...terms, options, selectedOptionId: "solver_queue" },
      })?.id
    ).toBe("solver_queue");
    expect(
      preparedWithdrawalOption({
        nextAction: submit,
        terms: { ...terms, options, selectedOptionId: "provider_order" },
      })
    ).toBeNull();
  });

  it("is none while the withdrawal waits for a choice, even among one option", () => {
    expect(
      preparedWithdrawalOption({
        nextAction: { type: "select_option" },
        terms: { ...terms, options: [option("recover_expired_escrow:request")] },
      })
    ).toBeNull();
  });

  it("is an older operation's only option, and none among several", () => {
    const older = (held: OperationOption[]) =>
      preparedWithdrawalOption({ nextAction: submit, terms: { ...terms, options: held } });
    expect(older([option("direct")])?.id).toBe("direct");
    expect(older(options)).toBeNull();
    expect(older([])).toBeNull();
  });
});

describe("withdrawals a later revision prepares", () => {
  const example = EARN_OPERATION_EXAMPLES.withdraw;
  const { intent } = example;
  if (intent.kind !== "earn.withdraw") throw new Error("Expected a withdrawal example");

  it("parse with a route on the intent and a selected option in the terms", () => {
    const parsed = operationSchema.parse({
      ...example,
      intent: { ...intent, route: "solver_queue" },
      terms: { ...example.terms, selectedOptionId: "solver_queue" },
    });
    expect(parsed.intent).toMatchObject({ kind: "earn.withdraw", route: "solver_queue" });
    expect(parsed.terms.selectedOptionId).toBe("solver_queue");
  });

  it("parse with a queued option's discount and fill window", () => {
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

  it("can't be requested with a route before preparation honors it", () => {
    const body = { positionId: intent.positionId, amount: { kind: "all" } };
    expect(prepareEarnWithdrawalSchema.safeParse(body).success).toBe(true);
    expect(prepareEarnWithdrawalSchema.safeParse({ ...body, route: "solver_queue" }).success).toBe(
      false
    );
  });
});

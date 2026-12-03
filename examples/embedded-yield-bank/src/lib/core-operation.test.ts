import { expect, it } from "vitest";
import { type EarnOperation, preparedRoute } from "./core-operation";

const instant = {
  id: "direct",
  label: "Instant withdrawal",
  settlement: "instant" as const,
};
const queued = {
  id: "solver_queue",
  label: "Queued withdrawal",
  settlement: "delayed" as const,
};

function withdrawal(
  terms: Pick<EarnOperation["terms"], "options" | "selectedOptionId">,
  nextAction: EarnOperation["nextAction"]
): EarnOperation {
  return {
    id: "operation",
    kind: "earn.withdraw",
    status: "prepared",
    intent: {
      kind: "earn.withdraw",
      positionId: "position",
      amount: { kind: "all" },
    },
    actionId: "action",
    version: 1,
    nextAction,
    terms: {
      expiresAt: null,
      estimate: null,
      minimum: null,
      fees: null,
      ...terms,
    },
    resourceRef: null,
    result: null,
    canCancel: false,
    cancelRequestedAt: null,
    error: null,
    createdAt: "2026-12-02T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
  };
}

it("reads the route terms.selectedOptionId names", () => {
  const operation = withdrawal(
    { options: [queued, instant], selectedOptionId: "solver_queue" },
    { type: "submit" }
  );
  expect(preparedRoute(operation)?.settlement).toBe("delayed");
});

it("reads an older withdrawal's only option, so its delayed warning stays", () => {
  const submit = { type: "submit" } as const;
  expect(preparedRoute(withdrawal({ options: [queued] }, submit))?.id).toBe(
    "solver_queue"
  );
  expect(
    preparedRoute(withdrawal({ options: [instant, queued] }, submit))
  ).toBeNull();
});

it("reads none while a recovery waits for a choice", () => {
  const choosing = withdrawal({ options: [queued] }, { type: "select_option" });
  expect(preparedRoute(choosing)).toBeNull();
});

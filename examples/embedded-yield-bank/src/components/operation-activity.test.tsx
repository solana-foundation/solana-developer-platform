// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { EarnOperation } from "@/lib/core-operation";
import { OperationActivity } from "./operation-activity";

const token = { mint: "usdc", symbol: "USDC" };

function operation(overrides: Partial<EarnOperation> = {}): EarnOperation {
  return {
    id: "operation",
    kind: "earn.deposit",
    status: "submitted",
    intent: {
      kind: "earn.deposit",
      strategyId: "strategy",
      source: { ownerAddress: "owner" },
      amount: { mint: "usdc", value: "10" },
    },
    actionId: "action",
    version: 1,
    nextAction: {
      type: "wait",
      reason: "Waiting for transaction confirmation",
    },
    terms: {
      expiresAt: null,
      estimate: null,
      minimum: null,
      fees: null,
      options: [],
    },
    resourceRef: { kind: "earn.movement", id: "movement" },
    result: null,
    canCancel: false,
    cancelRequestedAt: null,
    error: null,
    createdAt: "2026-11-18T12:00:00Z",
    updatedAt: "2026-11-18T12:00:00Z",
    ...overrides,
  };
}

function renderFeed(
  operations: EarnOperation[],
  confirming: ReadonlySet<string> = new Set()
) {
  const onOpen = vi.fn();
  render(
    <OperationActivity
      operations={operations}
      confirming={confirming}
      token={token}
      onOpen={onOpen}
    />
  );
  return onOpen;
}

afterEach(cleanup);

it("wires each approved transfer to its live status and the dialog", () => {
  const moving = operation();
  const onOpen = renderFeed([
    moving,
    operation({ id: "prepared", status: "prepared", resourceRef: null }),
  ]);
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByText("$10.00")).toBeDefined();
  expect(screen.getByText("Confirming")).toBeDefined();
  expect(
    screen.getByRole("progressbar", { name: "Transfer progress" })
  ).toHaveProperty("ariaValueNow", "2");
  fireEvent.click(screen.getByRole("button"));
  expect(onOpen).toHaveBeenCalledWith(moving);
});

it("shows what a completed transfer settled, or a dash, never the request", () => {
  const completed = { status: "completed", nextAction: null } as const;
  renderFeed([
    operation({
      ...completed,
      id: "settled",
      result: {
        positionId: "position",
        signature: "signature",
        settledAmount: { mint: "usdc", value: "9.99" },
        settlementOutcome: "delivered",
      },
    }),
    operation({
      ...completed,
      id: "unobserved",
      result: { positionId: "position", signature: "signature" },
    }),
    operation({
      ...completed,
      id: "recovered",
      kind: "earn.withdraw",
      intent: {
        kind: "earn.withdraw",
        positionId: "position",
        amount: { kind: "all" },
      },
      result: {
        positionId: "position",
        signature: "signature",
        settledAmount: { mint: "share-token", value: "3" },
        settlementOutcome: "recovered",
      },
    }),
  ]);
  expect(screen.getByText("$9.99")).toBeDefined();
  expect(screen.getByText("—")).toBeDefined();
  expect(screen.getByText(/^3 \(/).textContent).not.toContain("$");
  expect(screen.queryByText("$10.00")).toBeNull();
});

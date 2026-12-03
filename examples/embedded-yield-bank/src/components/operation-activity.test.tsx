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

it("shows a transfer in flight with its live step and progress", () => {
  renderFeed([operation()]);
  expect(screen.getByText("To savings")).toBeDefined();
  expect(screen.getByText("$10.00")).toBeDefined();
  expect(screen.getByText("Confirming")).toBeDefined();
  expect(
    screen.getByRole("progressbar", { name: "Transfer progress" })
  ).toHaveProperty("ariaValueNow", "2");
});

it("leaves preparations out until the customer confirms one", () => {
  const prepared = operation({ status: "prepared", resourceRef: null });
  renderFeed([prepared]);
  expect(screen.queryByText("To savings")).toBeNull();
  cleanup();
  renderFeed([prepared], new Set([prepared.id]));
  expect(screen.getByText("Approving")).toBeDefined();
});

it("hides a cancelled preparation but keeps a returned withdrawal", () => {
  renderFeed([
    operation({ id: "abandoned", status: "cancelled", resourceRef: null }),
    operation({
      id: "returned",
      kind: "earn.withdraw",
      intent: {
        kind: "earn.withdraw",
        positionId: "position",
        amount: { kind: "token", mint: "usdc", value: "4" },
      },
      status: "cancelled",
      resourceRef: { kind: "earn.withdrawal_request", id: "request" },
    }),
  ]);
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByText("Returned")).toBeDefined();
});

it("offers no actions, only a way to open the transfer", () => {
  const transfer = operation({
    status: "prepared",
    nextAction: { type: "refresh" },
    canCancel: true,
  });
  const onOpen = renderFeed([transfer], new Set([transfer.id]));
  expect(screen.getAllByRole("button")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button"));
  expect(onOpen).toHaveBeenCalledWith(transfer);
});

it("shows what a completed transfer settled", () => {
  renderFeed([
    operation({
      status: "completed",
      nextAction: null,
      result: {
        positionId: "position",
        signature: "signature",
        settledAmount: { mint: "usdc", value: "9.99" },
        settlementOutcome: "delivered",
      },
    }),
  ]);
  expect(screen.getByText("$9.99")).toBeDefined();
  expect(screen.getByText("Completed")).toBeDefined();
  expect(screen.queryByRole("progressbar")).toBeNull();
});

it("reports recovered shares without presenting them as dollars", () => {
  renderFeed([
    operation({
      kind: "earn.withdraw",
      intent: {
        kind: "earn.withdraw",
        positionId: "position",
        amount: { kind: "all" },
      },
      status: "completed",
      nextAction: null,
      result: {
        positionId: "position",
        signature: "cancel-signature",
        source: { ownerAddress: "owner" },
        settledAmount: { mint: "share-token", value: "3" },
        settlementOutcome: "recovered",
      },
    }),
  ]);
  expect(screen.getByText("Recovered")).toBeDefined();
  expect(screen.getByText("All holdings")).toBeDefined();
  expect(screen.queryByText(/\$/)).toBeNull();
});

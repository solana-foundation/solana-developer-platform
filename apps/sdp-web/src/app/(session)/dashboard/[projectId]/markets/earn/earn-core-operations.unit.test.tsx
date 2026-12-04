// @vitest-environment jsdom
import type { Operation } from "@sdp/types/operations";
import { cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as earnCoreData from "@/lib/earn-core-data";
import {
  EarnCoreOperations,
  type EarnWithdrawalRecovery,
  useEarnOperationStatusChanges,
  useRecoverableWithdrawal,
} from "./earn-core-operations";

const feed = vi.hoisted(() => ({
  operations: [] as Operation[] | undefined,
  activeIds: [] as string[],
  error: undefined as Error | undefined,
  hasMore: false,
  isLoadingMore: false,
  refresh: vi.fn(),
  loadMore: vi.fn(async () => {}),
}));
vi.mock("@/lib/earn-core-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/earn-core-data")>()),
  useEarnOperations: () => feed,
  isEarnOperationTerminal: (operation: Operation) =>
    ["completed", "failed", "cancelled"].includes(operation.status),
}));
vi.mock("@/i18n/provider", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) => key.split(".").at(-1),
}));
vi.mock("./earn-core-action-modal", () => ({
  EarnOperationReview: () => <p>Waiting for settlement</p>,
}));

function operation(id: string, status: Operation["status"]): Operation {
  return {
    id,
    kind: "earn.withdraw",
    status,
    environment: "sandbox",
    intent: { kind: "earn.withdraw", positionId: "closed-position", amount: { kind: "all" } },
    actionId: "action",
    version: 1,
    nextAction: status === "completed" ? null : { type: "wait", reason: "Waiting" },
    terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
    buildRef: null,
    resourceRef: null,
    result: {
      positionId: "closed-position",
      strategyId: "strategy",
      source: { walletId: "wallet" },
      signature: "signature",
      settledAmount: null,
      settlementOutcome: null,
    },
    canCancel: false,
    cancelRequestedAt: null,
    error: null,
    createdAt: "2026-11-18T00:00:00Z",
    updatedAt: "2026-11-18T00:00:00Z",
  };
}

/** A withdrawal whose provider request holds its escrow. */
function requestOperation(
  status: Operation["status"],
  overrides: Partial<Operation> = {}
): Operation {
  return {
    ...operation("escrow", status),
    resourceRef: { kind: "earn.withdrawal_request", id: "request" },
    ...overrides,
  };
}

const escrowedPosition = { id: "closed-position", label: "Escrowed vault" };

/** What the lookup behind a "View in Earn" link answers, and every movement it was asked for. */
const linked: { operation: Operation | null | undefined; lookups: (string | null)[] } = {
  operation: undefined,
  lookups: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  feed.operations = [];
  feed.activeIds = [];
  feed.error = undefined;
  feed.hasMore = false;
  feed.isLoadingMore = false;
  linked.operation = undefined;
  linked.lookups = [];
  vi.spyOn(earnCoreData, "useEarnLinkedOperation").mockImplementation((movementId) => {
    linked.lookups.push(movementId);
    return movementId === null ? undefined : linked.operation;
  });
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("reports a completion when the feed wins before the detail poll", () => {
  const onChange = vi.fn();
  feed.operations = [operation("current", "settling")];
  const hook = renderHook(() => useEarnOperationStatusChanges(onChange));
  expect(onChange).not.toHaveBeenCalled();
  const completed = operation("current", "completed");
  feed.operations = [completed];
  hook.rerender();
  expect(onChange).toHaveBeenCalledExactlyOnceWith(completed);
  feed.operations = [completed];
  hook.rerender();
  expect(onChange).toHaveBeenCalledTimes(1);
});

it("reports a status change that is not yet a completion, such as a request settling", () => {
  const onChange = vi.fn();
  feed.operations = [requestOperation("submitted")];
  const hook = renderHook(() => useEarnOperationStatusChanges(onChange));
  const settling = requestOperation("settling");
  feed.operations = [settling];
  hook.rerender();
  expect(onChange).toHaveBeenCalledExactlyOnceWith(settling);
});

it("draws a finished row without the review it no longer needs", () => {
  feed.operations = [operation("current", "completed")];
  render(<EarnCoreOperations onUpdated={vi.fn()} />);
  expect(screen.queryByText("Waiting for settlement")).toBeNull();
  expect(screen.getByText("completed")).toBeDefined();
});

it("says there are no movements yet, and loads in rows until the first read", () => {
  const view = render(<EarnCoreOperations onUpdated={vi.fn()} />);
  expect(screen.getByText("noOperationsTitle")).toBeDefined();
  feed.operations = undefined;
  view.rerender(<EarnCoreOperations onUpdated={vi.fn()} />);
  expect(document.querySelector('[data-earn-loading="movements"]')).not.toBeNull();
  expect(screen.queryByText("noOperationsTitle")).toBeNull();
});

it("scrolls the movement a View in Earn link names into view once, then lets the link go", () => {
  const scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoView;
  window.history.replaceState(null, "", "/?tab=movements&transaction=movement-linked");
  feed.operations = [
    {
      ...operation("linked", "completed"),
      resourceRef: { kind: "earn.movement", id: "movement-linked" },
    },
    operation("other", "completed"),
  ];
  const view = render(<EarnCoreOperations onUpdated={vi.fn()} />);
  expect(document.querySelectorAll('article[aria-current="true"]')).toHaveLength(1);
  expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "center" });
  // The feed holds the row, so nothing is looked up.
  expect(linked.lookups.every((movementId) => movementId === null)).toBe(true);
  // The URL drops the spent link while this visit keeps the row marked.
  expect(window.location.search).toBe("?tab=movements");

  // A later visit to Movements opens on the list, not on the old row.
  view.unmount();
  render(<EarnCoreOperations onUpdated={vi.fn()} />);
  expect(document.querySelectorAll('article[aria-current="true"]')).toHaveLength(0);
  expect(scrollIntoView).toHaveBeenCalledOnce();
});

it("looks up a link the feed lacks once it has read, then lists the row by date and marks it", () => {
  const scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoView;
  window.history.replaceState(null, "", "/?tab=movements&transaction=movement-old");
  feed.operations = undefined;
  const view = render(<EarnCoreOperations onUpdated={vi.fn()} />);
  expect(linked.lookups.every((movementId) => movementId === null)).toBe(true);

  // Active work can be older than the linked row, so the row goes by date, not last.
  feed.operations = [
    { ...operation("recent", "completed"), createdAt: "2026-11-18T00:00:00Z" },
    { ...operation("pending", "settling"), createdAt: "2026-09-01T00:00:00Z" },
  ];
  linked.operation = {
    ...operation("old", "completed"),
    resourceRef: { kind: "earn.movement", id: "movement-old" },
    createdAt: "2026-10-01T00:00:00Z",
  };
  view.rerender(<EarnCoreOperations onUpdated={vi.fn()} />);
  expect(linked.lookups.at(-1)).toBe("movement-old");
  const rows = [...document.querySelectorAll("article")];
  expect(rows.map((row) => row.getAttribute("aria-current"))).toEqual([null, "true", null]);
  expect(scrollIntoView).toHaveBeenCalledOnce();
  expect(feed.loadMore).not.toHaveBeenCalled();
});

it("marks a queued payout's withdrawal once, which the feed holds under its request", () => {
  Element.prototype.scrollIntoView = vi.fn();
  window.history.replaceState(
    null,
    "",
    "/?tab=movements&transaction=earn_queue_fulfillment_request"
  );
  const withdrawal = requestOperation("completed");
  feed.operations = [withdrawal, operation("other", "completed")];
  linked.operation = withdrawal;
  render(<EarnCoreOperations onUpdated={vi.fn()} />);
  expect(document.querySelectorAll("article")).toHaveLength(2);
  expect(document.querySelectorAll('article[aria-current="true"]')).toHaveLength(1);
});

it("names nothing and keeps the link when no operation is behind its movement", () => {
  window.history.replaceState(null, "", "/?tab=movements&transaction=older-movement");
  feed.operations = [operation("recent", "completed")];
  feed.hasMore = true;
  linked.operation = null;
  render(<EarnCoreOperations onUpdated={vi.fn()} />);
  expect(document.querySelectorAll("article")).toHaveLength(1);
  expect(document.querySelectorAll('article[aria-current="true"]')).toHaveLength(0);
  expect(window.location.search).toBe("?tab=movements&transaction=older-movement");
  expect(feed.loadMore).not.toHaveBeenCalled();
});

it("says why a finished operation failed, and nothing for one that completed", () => {
  feed.operations = [
    {
      ...operation("expired", "failed"),
      error: { code: "TRANSACTION_EXPIRED", message: "The transaction expired before signing" },
    },
    operation("delivered", "completed"),
  ];
  render(<EarnCoreOperations onUpdated={vi.fn()} />);
  expect(screen.getByText("The transaction expired before signing")).toBeDefined();
  expect(screen.getByText("failed")).toBeDefined();
  expect(screen.getByText("completed")).toBeDefined();
});

it("explains a sponsor refusal without offering recovery for the refused transaction", () => {
  const message =
    "The transaction fee sponsor rejected this transaction. Retrying will not help; check the transaction and sponsorship policy.";
  feed.operations = [
    {
      ...operation("refused", "failed"),
      nextAction: null,
      error: { code: "SIGNING_REJECTED", message },
    },
  ];
  render(<EarnCoreOperations onUpdated={vi.fn()} />);
  expect(screen.getByText(message)).toBeDefined();
  expect(screen.queryByRole("button", { name: "recoveryOptions" })).toBeNull();
});

it("does not report historical completions or a different source's completed history", () => {
  const onChange = vi.fn();
  feed.operations = [operation("first-source", "settling")];
  const hook = renderHook(() => useEarnOperationStatusChanges(onChange));
  feed.operations = [operation("other-source", "completed")];
  hook.rerender();
  expect(onChange).not.toHaveBeenCalled();
});

it("immediately reports a terminal projection returned by the active query", () => {
  const onChange = vi.fn();
  const completed = operation("just-completed", "completed");
  feed.operations = [completed];
  feed.activeIds = [completed.id];
  renderHook(() => useEarnOperationStatusChanges(onChange));
  expect(onChange).toHaveBeenCalledExactlyOnceWith(completed);
});

it("keeps the strategy name after a full exit removes its position", () => {
  feed.operations = [operation("closed", "completed")];
  render(
    <EarnCoreOperations
      onUpdated={vi.fn()}
      positions={[]}
      strategies={[{ id: "strategy", name: "Treasury strategy" }]}
    />
  );
  expect(screen.getByText("Treasury strategy")).toBeDefined();
});

it("keeps existing rows visible beside a failed background refresh", () => {
  feed.operations = [operation("current", "settling")];
  feed.error = new Error("Read unavailable");
  render(<EarnCoreOperations onUpdated={vi.fn()} />);
  expect(screen.getByText("Waiting for settlement")).toBeDefined();
  expect(screen.getByText("refreshFailed")).toBeDefined();
});

it("reopens the exit of a position whose shares a provider request holds", () => {
  const onOpen = vi.fn();
  feed.operations = [requestOperation("settling")];
  const view = render(
    <EarnCoreOperations
      onUpdated={vi.fn()}
      withdrawalRecovery={{ positions: [escrowedPosition], onOpen }}
    />
  );
  fireEvent.click(screen.getByRole("button", { name: "recoveryOptions" }));
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(escrowedPosition);
  // The entry comes from the feed, not the dialog, so a later poll or reload keeps it.
  feed.operations = [{ ...requestOperation("settling"), updatedAt: "2026-11-18T00:05:00Z" }];
  view.rerender(
    <EarnCoreOperations
      onUpdated={vi.fn()}
      withdrawalRecovery={{ positions: [escrowedPosition], onOpen }}
    />
  );
  expect(screen.getByRole("button", { name: "recoveryOptions" })).toBeDefined();
});

it("finds the withdrawal to link to by the rule its row offers recovery on", () => {
  const recovery = { positions: [escrowedPosition], onOpen: vi.fn() };
  feed.operations = [
    requestOperation("settling", {
      id: "direct",
      resourceRef: { kind: "earn.movement", id: "movement" },
    }),
    requestOperation("settling"),
  ];
  expect(renderHook(() => useRecoverableWithdrawal(recovery)).result.current?.id).toBe("escrow");
  expect(renderHook(() => useRecoverableWithdrawal(undefined)).result.current).toBeUndefined();
  const unlisted = { positions: [{ id: "other-position" }], onOpen: vi.fn() };
  expect(renderHook(() => useRecoverableWithdrawal(unlisted)).result.current).toBeUndefined();
});

it("finds the recorded position when the withdrawal named a discovered holding", () => {
  const onOpen = vi.fn();
  feed.operations = [
    requestOperation("settling", {
      intent: {
        kind: "earn.withdraw",
        positionId: "earn_discovered_holding",
        amount: { kind: "all" },
      },
    }),
  ];
  render(
    <EarnCoreOperations
      onUpdated={vi.fn()}
      withdrawalRecovery={{ positions: [escrowedPosition], onOpen }}
    />
  );
  fireEvent.click(screen.getByRole("button", { name: "recoveryOptions" }));
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(escrowedPosition);
});

it("keeps the action's height while the positions read decides whether it shows", () => {
  feed.operations = [requestOperation("settling")];
  const loading: EarnWithdrawalRecovery<typeof escrowedPosition> = {
    positions: [],
    onOpen: vi.fn(),
  };
  const view = render(<EarnCoreOperations onUpdated={vi.fn()} withdrawalRecovery={loading} />);
  const header = () =>
    screen.getByRole("heading", { name: "withdraw: allHoldings" }).parentElement?.className;
  const reserved = header();
  expect(reserved).toContain("min-h-[var(--button-height-md)]");
  expect(screen.queryByRole("button", { name: "recoveryOptions" })).toBeNull();
  view.rerender(
    <EarnCoreOperations
      onUpdated={vi.fn()}
      withdrawalRecovery={{ ...loading, positions: [escrowedPosition] }}
    />
  );
  expect(screen.getByRole("button", { name: "recoveryOptions" })).toBeDefined();
  expect(header()).toBe(reserved);
});

it("leaves recovery to the parent: no handler or an unlisted position offers none", () => {
  feed.operations = [requestOperation("settling")];
  const view = render(<EarnCoreOperations onUpdated={vi.fn()} positions={[escrowedPosition]} />);
  expect(screen.getByText("Escrowed vault")).toBeDefined();
  expect(screen.queryByRole("button", { name: "recoveryOptions" })).toBeNull();
  expect(
    screen.getByRole("heading", { name: "withdraw: allHoldings" }).parentElement?.className
  ).not.toContain("min-h-");
  view.rerender(
    <EarnCoreOperations
      onUpdated={vi.fn()}
      withdrawalRecovery={{ positions: [{ id: "other-position" }], onOpen: vi.fn() }}
    />
  );
  expect(screen.queryByRole("button", { name: "recoveryOptions" })).toBeNull();
});

it.each<[string, Operation]>([
  ["its request is still being created", requestOperation("submitted")],
  ["its request has resolved", requestOperation("completed")],
  [
    "a direct exit is settling",
    requestOperation("settling", { resourceRef: { kind: "earn.movement", id: "movement" } }),
  ],
  [
    "a deposit is settling",
    requestOperation("settling", {
      kind: "earn.deposit",
      intent: {
        kind: "earn.deposit",
        strategyId: "strategy",
        source: { walletId: "wallet" },
        amount: { mint: "usdc", value: "10" },
      },
    }),
  ],
])("offers no recovery when %s", (_, candidate) => {
  feed.operations = [candidate];
  render(
    <EarnCoreOperations
      onUpdated={vi.fn()}
      withdrawalRecovery={{ positions: [escrowedPosition], onOpen: vi.fn() }}
    />
  );
  expect(screen.queryByRole("button", { name: "recoveryOptions" })).toBeNull();
});

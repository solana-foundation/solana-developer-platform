// @vitest-environment jsdom
import type { Operation } from "@sdp/types/operations";
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testEarnOperation } from "@/test/earn-operations";
import { useEarnOperationStatusChanges } from "./earn-operation-status-changes";

const feed = vi.hoisted(() => ({
  operations: [] as Operation[] | undefined,
  activeIds: [] as string[],
}));
vi.mock("@/lib/earn-operations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/earn-operations")>()),
  useEarnOperations: () => feed,
}));

const operation = (id: string, status: Operation["status"]) => testEarnOperation({ id, status });

beforeEach(() => {
  feed.operations = [];
  feed.activeIds = [];
});
afterEach(cleanup);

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
  feed.operations = [operation("request", "submitted")];
  const hook = renderHook(() => useEarnOperationStatusChanges(onChange));
  const settling = operation("request", "settling");
  feed.operations = [settling];
  hook.rerender();
  expect(onChange).toHaveBeenCalledExactlyOnceWith(settling);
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

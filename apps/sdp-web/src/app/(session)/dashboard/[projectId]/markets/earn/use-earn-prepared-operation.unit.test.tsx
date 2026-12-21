// @vitest-environment jsdom

import type { Operation, OperationIntent } from "@sdp/types/operations";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { usePreparedOperation } from "./use-earn-prepared-operation";

const mocks = vi.hoisted(() => ({ prepare: vi.fn() }));
vi.mock("./earn-operation-keys", () => ({ prepareEarnOperation: mocks.prepare }));
vi.mock("@/i18n/provider", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) => key.split(".").at(-1),
}));

const FINGERPRINT = "withdraw:position:10";
const WITHDRAW_INTENT: OperationIntent = {
  kind: "earn.withdraw",
  positionId: "position",
  amount: { kind: "all" },
};

/** A withdrawal of All prepared on its instant route, the answer a preparation brings. */
function withdrawal(changes: Partial<Operation> = {}): Operation {
  return {
    id: "operation",
    kind: "earn.withdraw",
    status: "prepared",
    environment: "sandbox",
    intent: WITHDRAW_INTENT,
    actionId: "action",
    version: 1,
    nextAction: { type: "submit" },
    terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
    buildRef: null,
    resourceRef: null,
    result: null,
    canCancel: false,
    cancelRequestedAt: null,
    error: null,
    createdAt: "2026-12-10T12:00:00.000Z",
    updatedAt: "2026-12-10T12:00:00.000Z",
    ...changes,
  };
}

/** The work SDP has accepted and is carrying out, as the shared feed reports it. */
const accepted = () =>
  withdrawal({
    status: "submitted",
    nextAction: { type: "wait", reason: "Confirming" },
  });

/** A preparation whose answer the test holds back, so a run is in flight until it answers. */
function heldAnswer() {
  let answer: ((operation: Operation) => void) | undefined;
  const promise = new Promise<Operation>((resolve) => {
    answer = resolve;
  });
  return {
    promise,
    resolveWith(operation: Operation) {
      if (answer === undefined) throw new Error("Expected a preparation in flight");
      answer(operation);
    },
  };
}

afterEach(() => {
  cleanup();
  mocks.prepare.mockReset();
});

describe("usePreparedOperation", () => {
  it("replaces a shown preparation when a re-preparation answers while it still stands", async () => {
    const onUpdated = vi.fn();
    const first = withdrawal();
    mocks.prepare.mockResolvedValue(first);
    const { result } = renderHook(() => usePreparedOperation(onUpdated));
    await act(async () => {
      await result.current.run(FINGERPRINT, WITHDRAW_INTENT);
    });
    expect(result.current.prepared).toEqual(first);
    expect(result.current.busy).toBe(false);

    // A second preparation of the same inputs runs while the first still shows, and its
    // answer takes the review's place: only work that left `prepared` is held.
    const held = heldAnswer();
    mocks.prepare.mockReturnValue(held.promise);
    let second!: Promise<void>;
    act(() => {
      second = result.current.run(FINGERPRINT, WITHDRAW_INTENT);
    });
    expect(result.current.busy).toBe(true);
    expect(result.current.prepared).toEqual(first);
    const replacement = withdrawal({ actionId: "action-2", version: 2 });
    await act(async () => {
      held.resolveWith(replacement);
      await second;
    });
    expect(result.current.prepared).toEqual(replacement);
    expect(result.current.busy).toBe(false);
    expect(onUpdated).toHaveBeenLastCalledWith(replacement);
  });

  it("keeps accepted work on review when a late preparation answers, and still reports it", async () => {
    const onUpdated = vi.fn();
    mocks.prepare.mockResolvedValueOnce(withdrawal());
    const { result } = renderHook(() => usePreparedOperation(onUpdated));
    await act(async () => {
      await result.current.run(FINGERPRINT, WITHDRAW_INTENT);
    });

    // A re-preparation is in flight when the review's submission is accepted:
    const held = heldAnswer();
    mocks.prepare.mockReturnValue(held.promise);
    let second!: Promise<void>;
    act(() => {
      second = result.current.run(FINGERPRINT, WITHDRAW_INTENT);
    });
    act(() => {
      result.current.update(accepted());
    });
    expect(result.current.prepared).toEqual(accepted());

    // Its answer lands afterwards: the submitted work stays on review, and the feed still
    // hears the answer (`use-earn-submission-handoff` reports it as the section closes).
    const late = withdrawal({ actionId: "action-2", version: 2 });
    await act(async () => {
      held.resolveWith(late);
      await second;
    });
    expect(result.current.prepared).toEqual(accepted());
    expect(result.current.busy).toBe(false);
    expect(onUpdated).toHaveBeenLastCalledWith(late);
  });

  it("lets go of terms still prepared and never of accepted work", async () => {
    mocks.prepare.mockResolvedValue(withdrawal());
    const { result } = renderHook(() => usePreparedOperation());
    await act(async () => {
      await result.current.run(FINGERPRINT, WITHDRAW_INTENT);
    });
    act(() => {
      result.current.drop();
    });
    expect(result.current.prepared).toBeUndefined();

    // An acceptance of the operation it holds is adopted, and an edit never lets it go:
    await act(async () => {
      await result.current.run(FINGERPRINT, WITHDRAW_INTENT);
    });
    act(() => {
      result.current.update(accepted());
    });
    expect(result.current.prepared).toEqual(accepted());
    act(() => {
      result.current.drop();
    });
    expect(result.current.prepared).toEqual(accepted());
  });
});

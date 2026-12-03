// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as api from "@/lib/api";
import * as coreApi from "@/lib/core-api";
import type { EarnOperation } from "@/lib/core-operation";
import type { DashboardData, YieldStrategy } from "@/types";
import { useDashboardController } from "./use-dashboard-controller";

const { ApiError } = api;

/** Spies on the real modules; anything a test does not stub refuses. */
function spyOnReads() {
  const unstubbed = new Error("Not stubbed in this test");
  return {
    getDashboard: vi.spyOn(api, "getDashboard").mockRejectedValue(unstubbed),
    getOperations: vi.spyOn(api, "getOperations").mockRejectedValue(unstubbed),
    submit: vi
      .spyOn(coreApi, "submitPreparedOperation")
      .mockRejectedValue(unstubbed),
    cancel: vi
      .spyOn(coreApi, "requestOperationCancellation")
      .mockRejectedValue(unstubbed),
    resume: vi.spyOn(coreApi, "resumePendingOperation").mockResolvedValue(null),
    saved: vi.spyOn(coreApi, "hasSavedSubmission").mockReturnValue(false),
  };
}

let mocks: ReturnType<typeof spyOnReads>;

const strategy: YieldStrategy = {
  id: "strategy",
  provider: "veda",
  providerReference: "vault",
  name: "Veda USDC vault",
  sourceKind: "defi",
  depositMints: ["usdc"],
  liquidityTerm: "instant",
  status: "active",
  hostCluster: "devnet",
  fundable: true,
  capabilities: { deposit: true },
  depositSlippage: null,
  withdrawalSlippage: null,
};

function operation(status: EarnOperation["status"]): EarnOperation {
  return {
    id: "operation",
    kind: "earn.deposit",
    status,
    intent: {
      kind: "earn.deposit",
      strategyId: "strategy",
      source: { ownerAddress: "owner" },
      amount: { mint: "usdc", value: "1.5" },
    },
    actionId: "action",
    version: 1,
    nextAction: null,
    terms: {
      expiresAt: null,
      estimate: null,
      minimum: null,
      fees: [],
      options: [],
    },
    resourceRef: null,
    result: null,
    canCancel: false,
    cancelRequestedAt: null,
    error: null,
    createdAt: "2026-12-02T12:00:00.000Z",
    updatedAt: "2026-12-02T12:00:00.000Z",
  };
}

function dashboard(
  checking: string,
  operations: EarnOperation[]
): DashboardData {
  return {
    wallet: { address: "owner", cluster: "devnet" },
    token: { mint: "usdc", symbol: "USDC" },
    checking: { balance: checking },
    savings: {
      strategy,
      position: null,
      balance: "0",
      earned: "0",
    },
    total: checking,
    operations,
    connection: { apiLabel: "Local SDP", checkedAt: "2026-12-02T12:00:00Z" },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks = spyOnReads();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("shows a confirmed transfer at once and finishes it with the balances it changed", async () => {
  const prepared = operation("prepared");
  mocks.getDashboard.mockResolvedValueOnce(dashboard("10", [prepared]));
  const { result } = renderHook(() => useDashboardController());
  await act(() => vi.advanceTimersByTimeAsync(0));

  let accept: (value: EarnOperation) => void = () => {};
  mocks.submit.mockReturnValue(
    new Promise<EarnOperation>((resolve) => {
      accept = resolve;
    })
  );
  act(() => void result.current.confirm(prepared));
  expect(result.current.confirming.has(prepared.id)).toBe(true);

  await act(async () => accept(operation("queued")));
  expect(result.current.view?.operations[0]?.status).toBe("queued");

  // In flight: one light read per tick, no dashboard read.
  mocks.getOperations.mockResolvedValueOnce([operation("submitted")]);
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(mocks.getOperations).toHaveBeenLastCalledWith(["operation"]);
  expect(result.current.view?.operations[0]?.status).toBe("submitted");
  expect(mocks.getDashboard).toHaveBeenCalledTimes(1);

  // Completed on the light read: nothing flips until the dashboard read lands.
  let land: (value: DashboardData) => void = () => {};
  mocks.getDashboard.mockReturnValueOnce(
    new Promise<DashboardData>((resolve) => {
      land = resolve;
    })
  );
  mocks.getOperations.mockResolvedValueOnce([operation("completed")]);
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(result.current.view?.operations[0]?.status).toBe("submitted");
  expect(result.current.view?.checking.balance).toBe("10");

  await act(async () => land(dashboard("8.5", [operation("completed")])));
  expect(result.current.view?.operations[0]?.status).toBe("completed");
  expect(result.current.view?.checking.balance).toBe("8.5");

  // Nothing in flight: the light reads stop.
  const reads = mocks.getOperations.mock.calls.length;
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(mocks.getOperations).toHaveBeenCalledTimes(reads);
});

it("never polls for a preparation nobody confirmed", async () => {
  mocks.getDashboard.mockResolvedValue(
    dashboard("10", [operation("prepared")])
  );
  renderHook(() => useDashboardController());
  await act(() => vi.advanceTimersByTimeAsync(0));
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(mocks.getOperations).not.toHaveBeenCalled();
});

it("reads every two seconds while a transfer moves, then backs off", async () => {
  mocks.getDashboard.mockResolvedValue(
    dashboard("10", [operation("settling")])
  );
  mocks.getOperations.mockResolvedValue([operation("settling")]);
  renderHook(() => useDashboardController());
  await act(() => vi.advanceTimersByTimeAsync(0));

  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(mocks.getOperations).toHaveBeenCalledTimes(30);

  await act(() => vi.advanceTimersByTimeAsync(4 * 60_000));
  const still = mocks.getOperations.mock.calls.length;
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(mocks.getOperations.mock.calls.length - still).toBe(6);
});

it("holds background dashboard reads for as long as anything is in flight", async () => {
  mocks.getDashboard.mockResolvedValue(
    dashboard("10", [operation("settling")])
  );
  mocks.getOperations.mockResolvedValue([operation("settling")]);
  renderHook(() => useDashboardController());
  await act(() => vi.advanceTimersByTimeAsync(0));

  await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
  expect(mocks.getDashboard).toHaveBeenCalledTimes(1);
});

it("falls back to dashboard reads when the API refuses the light read", async () => {
  mocks.getDashboard
    .mockResolvedValueOnce(dashboard("10", [operation("submitted")]))
    .mockResolvedValue(dashboard("8.5", [operation("completed")]));
  mocks.getOperations.mockRejectedValue(new ApiError(400, "Unknown query"));
  const { result } = renderHook(() => useDashboardController());
  await act(() => vi.advanceTimersByTimeAsync(0));

  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(result.current.view?.operations[0]?.status).toBe("completed");
  expect(result.current.view?.checking.balance).toBe("8.5");
  expect(mocks.getOperations).toHaveBeenCalledTimes(1);
});

it("pauses light reads for the interval a 429 asks for", async () => {
  mocks.getDashboard.mockResolvedValue(
    dashboard("10", [operation("submitted")])
  );
  mocks.getOperations
    .mockRejectedValueOnce(new ApiError(429, "Slow down", 10_000))
    .mockResolvedValue([operation("submitted")]);
  renderHook(() => useDashboardController());
  await act(() => vi.advanceTimersByTimeAsync(0));

  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(mocks.getOperations).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(8_000));
  expect(mocks.getOperations).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(mocks.getOperations).toHaveBeenCalledTimes(2);
});

it("stops asking to cancel only once the key is refused", async () => {
  const prepared = { ...operation("prepared"), canCancel: true };
  mocks.getDashboard.mockResolvedValue(dashboard("10", [prepared]));
  mocks.cancel
    .mockRejectedValueOnce(new Error("Network unavailable"))
    .mockRejectedValueOnce(new ApiError(403, "Earn Manage is required"));
  const { result } = renderHook(() => useDashboardController());
  await act(() => vi.advanceTimersByTimeAsync(0));

  await act(() => result.current.discard(prepared));
  await act(() => result.current.discard({ ...prepared, id: "second" }));
  await act(() => result.current.discard({ ...prepared, id: "third" }));
  expect(mocks.cancel).toHaveBeenCalledTimes(2);
});

it("finishes a submission SDP answers as already completed with its balances", async () => {
  const prepared = operation("prepared");
  mocks.getDashboard
    .mockResolvedValueOnce(dashboard("10", [prepared]))
    .mockResolvedValueOnce(dashboard("8.5", [operation("completed")]));
  mocks.submit.mockResolvedValue(operation("completed"));
  const { result } = renderHook(() => useDashboardController());
  await act(() => vi.advanceTimersByTimeAsync(0));

  await act(() => result.current.confirm(prepared));
  expect(mocks.getDashboard).toHaveBeenCalledTimes(2);
  expect(result.current.view?.operations[0]?.status).toBe("completed");
  expect(result.current.view?.checking.balance).toBe("8.5");
});

it("keeps a finished transfer in flight until a dashboard read carries its balances", async () => {
  mocks.getDashboard
    .mockResolvedValueOnce(dashboard("10", [operation("settling")]))
    .mockRejectedValueOnce(new ApiError(503, "Unavailable"))
    .mockResolvedValueOnce(dashboard("8.5", [operation("completed")]));
  mocks.getOperations.mockResolvedValue([operation("completed")]);
  const { result } = renderHook(() => useDashboardController());
  await act(() => vi.advanceTimersByTimeAsync(0));

  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(result.current.view?.operations[0]?.status).toBe("settling");
  expect(result.current.view?.checking.balance).toBe("10");

  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(result.current.view?.operations[0]?.status).toBe("completed");
  expect(result.current.view?.checking.balance).toBe("8.5");
});

it("keeps a confirmation watched when SDP answers final but the read fails", async () => {
  const prepared = operation("prepared");
  mocks.getDashboard
    .mockResolvedValueOnce(dashboard("10", [prepared]))
    .mockRejectedValueOnce(new ApiError(503, "Unavailable"))
    .mockResolvedValueOnce(dashboard("8.5", [operation("completed")]));
  mocks.submit.mockResolvedValue(operation("completed"));
  mocks.getOperations.mockResolvedValue([operation("completed")]);
  const { result } = renderHook(() => useDashboardController());
  await act(() => vi.advanceTimersByTimeAsync(0));

  await act(() => result.current.confirm(prepared));
  expect(result.current.confirming.has(prepared.id)).toBe(true);
  expect(result.current.view?.checking.balance).toBe("10");

  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(result.current.confirming.has(prepared.id)).toBe(false);
  expect(result.current.view?.operations[0]?.status).toBe("completed");
  expect(result.current.view?.checking.balance).toBe("8.5");
});

it("reads the dashboard after a final submit, not a read already in flight", async () => {
  const prepared = operation("prepared");
  let finishStaleRead: (value: DashboardData) => void = () => {};
  mocks.getDashboard
    .mockResolvedValueOnce(dashboard("10", [prepared]))
    .mockReturnValueOnce(
      new Promise<DashboardData>((resolve) => {
        finishStaleRead = resolve;
      })
    )
    .mockResolvedValueOnce(dashboard("8.5", [operation("completed")]));
  mocks.submit.mockResolvedValue(operation("completed"));
  const { result } = renderHook(() => useDashboardController());
  await act(() => vi.advanceTimersByTimeAsync(0));

  act(() => result.current.refresh());
  let confirmed: Promise<unknown> = Promise.resolve();
  act(() => {
    confirmed = result.current.confirm(prepared);
  });
  await act(async () => finishStaleRead(dashboard("10", [prepared])));
  await act(() => confirmed);
  expect(mocks.getDashboard).toHaveBeenCalledTimes(3);
  expect(result.current.view?.checking.balance).toBe("8.5");
});

it("retries the light read after a transient failure instead of falling back", async () => {
  mocks.getDashboard.mockResolvedValue(
    dashboard("10", [operation("submitted")])
  );
  mocks.getOperations
    .mockRejectedValueOnce(new Error("Network unavailable"))
    .mockResolvedValue([operation("submitted")]);
  renderHook(() => useDashboardController());
  await act(() => vi.advanceTimersByTimeAsync(0));

  await act(() => vi.advanceTimersByTimeAsync(4_000));
  expect(mocks.getOperations).toHaveBeenCalledTimes(2);
  expect(mocks.getDashboard).toHaveBeenCalledTimes(1);
});

it.each([true, false])(
  "after a failed submit, keeps the transfer confirming only when it is saved (%s)",
  async (saved) => {
    const prepared = operation("prepared");
    mocks.getDashboard.mockResolvedValue(dashboard("10", [prepared]));
    mocks.submit.mockRejectedValue(new Error("Network unavailable"));
    mocks.saved.mockReturnValue(saved);
    const { result } = renderHook(() => useDashboardController());
    await act(() => vi.advanceTimersByTimeAsync(0));

    await act(() => result.current.confirm(prepared).catch(() => undefined));
    expect(result.current.confirming.has(prepared.id)).toBe(saved);
  }
);

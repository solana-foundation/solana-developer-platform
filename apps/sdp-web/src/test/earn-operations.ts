import type { Operation } from "@sdp/types/operations";
import type { useEarnOperations } from "@/lib/earn-operations";
import { requiredWellKnownMint } from "./well-known-mints";

/**
 * A settled Earn deposit of 250 USDC, as the operations feed returns it, with `changes` applied.
 *
 * @param changes - The fields a test sets; the rest describe a completed deposit with no
 *   settlement recorded.
 * @returns The operation.
 */
export function testEarnOperation(changes: Partial<Operation> = {}): Operation {
  return {
    id: "deposit-1",
    kind: "earn.deposit",
    status: "completed",
    environment: "sandbox",
    intent: {
      kind: "earn.deposit",
      strategyId: "strategy-kamino",
      source: { walletId: "wallet-1" },
      amount: { mint: requiredWellKnownMint("USDC", "mainnet-beta"), value: "250" },
    },
    actionId: "action",
    version: 1,
    nextAction: null,
    terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
    buildRef: null,
    resourceRef: null,
    result: null,
    canCancel: false,
    cancelRequestedAt: null,
    error: null,
    createdAt: "2026-11-12T00:00:00Z",
    updatedAt: "2026-11-12T00:05:00Z",
    ...changes,
  };
}

/** The share mint of the position the withdrawal fixtures leave. */
export const TEST_SHARE_MINT = "Share1111111111111111111111111111111111111";

/** The exits that leave a withdrawal pending with its provider. */
type DelayedRoute = "operator_redemption" | "provider_order" | "solver_queue";

/**
 * A withdrawal its provider holds and has not paid, as the operations feed returns it: 95 shares,
 * quoted at 100 USDC. A provider order has no quote and can't be cancelled, and a solver-queue
 * request can't be until it expires (`testUnpaidWithdrawal`).
 *
 * @param changes - The fields a test sets.
 * @param route - The exit it takes.
 * @returns The operation.
 */
export function testPendingWithdrawal(
  changes: Partial<Operation> = {},
  route: DelayedRoute = "operator_redemption"
): Operation {
  const ordered = route === "provider_order";
  const quoted = { mint: requiredWellKnownMint("USDC", "mainnet-beta"), value: "100" };
  return testEarnOperation({
    id: "withdrawal-1",
    kind: "earn.withdraw",
    status: "settling",
    intent: { kind: "earn.withdraw", positionId: "position-1", amount: { kind: "all" } },
    nextAction: { type: "wait", reason: "Waiting for the provider" },
    terms: {
      expiresAt: null,
      inputAmount: { mint: TEST_SHARE_MINT, value: "95" },
      estimate: ordered ? null : quoted,
      minimum: null,
      fees: null,
      options: [
        {
          id: route,
          label: route,
          settlement: "delayed",
          estimatedSeconds: null,
          mechanism: route,
          amount: ordered ? undefined : quoted,
        },
      ],
      selectedOptionId: route,
    },
    resourceRef: ordered
      ? { kind: "earn.movement", id: "movement-1" }
      : { kind: "earn.withdrawal_request", id: "request-1" },
    result: {
      positionId: "position-1",
      strategyId: "strategy-kamino",
      signature: "signature",
      source: { walletId: "wallet-1" },
      settledAmount: null,
      settlementOutcome: null,
    },
    canCancel: route === "operator_redemption",
    ...changes,
  });
}

/**
 * A solver-queue withdrawal whose payment window ended on Nov 25 with nothing paid, so it can be
 * cancelled.
 *
 * @param changes - The fields a test sets.
 * @returns The operation.
 */
export function testUnpaidWithdrawal(changes: Partial<Operation> = {}): Operation {
  const withdrawal = testPendingWithdrawal({ canCancel: true }, "solver_queue");
  return {
    ...withdrawal,
    result: withdrawal.result && {
      ...withdrawal.result,
      withdrawalRequest: {
        status: "expired_cancelable",
        paymentCanStartAt: "2026-11-18T00:00:00Z",
        sharesRecoverableAfter: "2026-11-25T00:00:00Z",
      },
    },
    ...changes,
  };
}

/**
 * The operation `/cancel` answers with for a withdrawal its provider holds, once submitted. A
 * solver-queue request's names the request it closes and the shares it returns; a redemption's
 * states neither.
 *
 * @param withdrawal - The withdrawal it takes back.
 * @param changes - The fields a test sets.
 * @returns The operation.
 */
export function testCancellation(
  withdrawal: Operation,
  changes: Partial<Operation> = {}
): Operation {
  if (withdrawal.intent.kind !== "earn.withdraw") throw new Error("Expected a withdrawal");
  const queued = withdrawal.terms.selectedOptionId === "solver_queue";
  const mechanism = queued ? "recover_expired_escrow" : "release_current_redemption";
  const id = queued ? `${mechanism}:${withdrawal.resourceRef?.id}` : mechanism;
  const returned = queued ? (withdrawal.terms.inputAmount ?? null) : null;
  return testEarnOperation({
    id: `cancel-${withdrawal.id}`,
    kind: "earn.withdraw",
    status: "submitted",
    intent: {
      kind: "earn.withdraw",
      positionId: withdrawal.intent.positionId,
      amount: { kind: "all" },
    },
    nextAction: { type: "wait", reason: "Submitted" },
    terms: {
      expiresAt: null,
      inputAmount: returned,
      estimate: returned,
      minimum: returned,
      fees: null,
      options: [
        {
          id,
          label: mechanism,
          settlement: "instant",
          estimatedSeconds: null,
          mechanism,
          amount: returned ?? undefined,
        },
      ],
      selectedOptionId: id,
    },
    resourceRef: {
      kind: queued ? "earn.withdrawal_recovery" : "earn.redemption_release",
      id: `${mechanism}-1`,
    },
    ...changes,
  });
}

/**
 * A withdrawal's cancellation, and the withdrawal as SDP answers it from the cancellation's
 * submission: marked, and not cancellable again.
 *
 * @param withdrawal - The withdrawal being taken back.
 * @param changes - The fields a test sets on the cancellation.
 * @returns Both, newest first, as the operations feed lists them.
 */
export function testWithdrawalBeingCancelled(
  withdrawal: Operation,
  changes: Partial<Operation> = {}
): [Operation, Operation] {
  const cancellation = testCancellation(withdrawal, changes);
  return [
    cancellation,
    { ...withdrawal, canCancel: false, cancelRequestedAt: cancellation.createdAt },
  ];
}

/** A settled feed read, with the supplied operation or read-state overrides. */
export function testEarnOperationsFeed(
  overrides: Partial<ReturnType<typeof useEarnOperations>> = {}
): ReturnType<typeof useEarnOperations> {
  return {
    operations: [],
    activeIds: [],
    activeError: undefined,
    ended: [],
    error: undefined,
    isLoading: false,
    historyExpanded: false,
    hasMore: false,
    isLoadingMore: false,
    isRefreshingHistory: false,
    refreshes: 0,
    loadMore: async () => {},
    retry: async () => undefined,
    refresh: async () => undefined,
    ...overrides,
  };
}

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

/** A settled feed read, with the supplied operation or read-state overrides. */
export function testEarnOperationsFeed(
  overrides: Partial<ReturnType<typeof useEarnOperations>> = {}
): ReturnType<typeof useEarnOperations> {
  return {
    operations: [],
    activeIds: [],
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

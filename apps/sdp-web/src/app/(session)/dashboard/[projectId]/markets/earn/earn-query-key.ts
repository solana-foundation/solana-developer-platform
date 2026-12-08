import type { Operation } from "@sdp/types/operations";
import type { Arguments } from "swr";
import type { EarnMovementActiveFilter, EarnMovementHistoryFilter } from "./earn-movement-list";

const MOVEMENT_HISTORY_KEY = "dashboard-earn-movement-history";
const MOVEMENT_ACTIVE_KEY = "dashboard-earn-movement-active";

export const earnQueryKeys = {
  operationProgress: () => "dashboard-earn-operation-progress",
  operationsPaging: () => "dashboard-earn-operations-paging",
  operations: () => "dashboard-earn-movements",
  latestMovementHistory: () => "dashboard-earn-latest-movement-history",
  operation: (id: string) => ["dashboard-earn-operation", id] as const,
  linkedOperation: (movementId: string) => ["dashboard-earn-linked-operation", movementId] as const,
  /** Activity's filtered history: one key per server filter, never the feed's. */
  movementHistory: (filter: EarnMovementHistoryFilter) =>
    [
      MOVEMENT_HISTORY_KEY,
      filter.kind ?? "",
      filter.status,
      filter.strategyId ?? "",
      filter.word ?? "",
    ] as const,
  /** A strategy's active work, re-read whenever the feed's active set changes. */
  movementActive: (filter: EarnMovementActiveFilter, activeIds: readonly string[]) =>
    [
      MOVEMENT_ACTIVE_KEY,
      filter.kind ?? "",
      filter.strategyId,
      [...activeIds].sort().join(","),
    ] as const,
  strategies: ({ cluster }: { cluster: string }) => ["dashboard-earn-strategies", cluster] as const,
  customerPositions: () => "dashboard-earn-wallet-position-summary",
  vaultPositions: () => "dashboard-earn-vault-positions",
  fundingWallets: () => "dashboard-earn-funding-wallets",
  /** SDP's Earn receipt tokens, per project: each project reads its own cluster's catalogue. */
  receiptTokens: (projectId: string) => ["dashboard-earn-receipt-tokens", projectId] as const,
};

/** What a filtered history key holds: the rows read so far and where the next page starts. */
export interface EarnMovementHistoryPages {
  operations: Operation[];
  nextCursor: string | null;
  /** Which read of the key this is: a page or a failure begun under an earlier one is dropped. */
  generation: number;
}

/**
 * Whether a cache key is one of Activity's filtered reads, which a feed refresh re-reads with the
 * feed so every list goes back to its newest page together.
 */
export function isEarnFilteredMovementKey(key: Arguments): boolean {
  return Array.isArray(key) && (key[0] === MOVEMENT_HISTORY_KEY || key[0] === MOVEMENT_ACTIVE_KEY);
}

/** Whether a cache key is a filtered history read, whose data is `EarnMovementHistoryPages`. */
export function isEarnMovementHistoryKey(key: Arguments): boolean {
  return Array.isArray(key) && key[0] === MOVEMENT_HISTORY_KEY;
}

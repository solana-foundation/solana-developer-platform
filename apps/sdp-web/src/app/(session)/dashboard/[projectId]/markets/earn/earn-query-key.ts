import type { ActivityScope } from "@sdp/types/unified-transactions";
import type { Arguments } from "swr";
import type { EarnCustomersQuery } from "@/lib/earn-client";
import type { EarnMovementActiveFilter, EarnMovementHistoryFilter } from "./earn-movement-list";

const MOVEMENT_HISTORY_KEY = "dashboard-earn-movement-history";
const MOVEMENT_ACTIVE_KEY = "dashboard-earn-movement-active";
const CUSTOMERS_KEY = "dashboard-earn-customers";

export const earnQueryKeys = {
  depositEligibility: (
    projectId: string | undefined,
    strategyId: string,
    walletId: string,
    swapMints?: string
  ) => ["dashboard-earn-deposit-eligibility", projectId, strategyId, walletId, swapMints] as const,
  operationProgress: () => "dashboard-earn-operation-progress",
  movementOlderPages: () => "dashboard-earn-movement-older-pages",
  operationsPaging: () => "dashboard-earn-operations-paging",
  operations: () => "dashboard-earn-movements",
  latestMovementHistory: () => "dashboard-earn-latest-movement-history",
  operation: (id: string) => ["dashboard-earn-operation", id] as const,
  linkedOperation: (movementId: string, scope: ActivityScope = "organization") =>
    ["dashboard-earn-linked-operation", movementId, scope] as const,
  /** Activity's filtered history: one key per server filter, never the feed's. */
  movementHistory: (filter: EarnMovementHistoryFilter) =>
    [
      MOVEMENT_HISTORY_KEY,
      filter.scope ?? "organization",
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
  customerOperations: (project: string, address: string, cursor?: string) =>
    ["customer-operations", project, address, cursor] as const,
  isCustomerOperations: (key: Arguments, project: string, address: string) =>
    Array.isArray(key) &&
    key[0] === "customer-operations" &&
    key[1] === project &&
    key[2] === address,
  customers: (project: string, query: EarnCustomersQuery) =>
    [
      CUSTOMERS_KEY,
      project,
      query.view,
      query.provider,
      query.providerReference,
      query.search,
      query.ownerAddress,
      query.page,
      query.pageSize,
    ] as const,
  isCustomers: (key: Arguments, project: string) =>
    Array.isArray(key) && key[0] === CUSTOMERS_KEY && key[1] === project,
  customerPositions: () => "dashboard-earn-wallet-position-summary",
  vaultPositions: () => "dashboard-earn-vault-positions",
  fundingWallets: () => "dashboard-earn-funding-wallets",
  /** One custody wallet's Earn holdings, for its receipt-token balance rows. */
  walletHoldings: (projectId: string, custodyWalletId: string) =>
    ["dashboard-earn-wallet-holdings", projectId, custodyWalletId] as const,
  /**
   * Every custody wallet's Earn holdings in a project, for the Overview's aggregate balances,
   * read again whenever the set of unpriced tokens it would value changes.
   */
  projectHoldings: (projectId: string, unpricedMints: string) =>
    ["dashboard-earn-project-holdings", projectId, unpricedMints] as const,
};

/**
 * Whether a cache key is one of Activity's filtered reads, which a feed refresh re-reads with the
 * feed so every list goes back to its newest page together.
 */
export function isEarnFilteredMovementKey(key: Arguments): boolean {
  return Array.isArray(key) && (key[0] === MOVEMENT_HISTORY_KEY || key[0] === MOVEMENT_ACTIVE_KEY);
}

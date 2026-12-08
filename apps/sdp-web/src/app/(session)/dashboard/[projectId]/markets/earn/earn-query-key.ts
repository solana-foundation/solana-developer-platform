export const earnQueryKeys = {
  operationProgress: () => "dashboard-earn-operation-progress",
  operationsPaging: () => "dashboard-earn-operations-paging",
  operations: () => "dashboard-earn-movements",
  latestMovementHistory: () => "dashboard-earn-latest-movement-history",
  operation: (id: string) => ["dashboard-earn-operation", id] as const,
  linkedOperation: (movementId: string) => ["dashboard-earn-linked-operation", movementId] as const,
  strategies: ({ cluster }: { cluster: string }) => ["dashboard-earn-strategies", cluster] as const,
  customerPositions: () => "dashboard-earn-wallet-position-summary",
  vaultPositions: () => "dashboard-earn-vault-positions",
  fundingWallets: () => "dashboard-earn-funding-wallets",
  /** SDP's Earn receipt tokens, per project: each project reads its own cluster's catalogue. */
  receiptTokens: (projectId: string) => ["dashboard-earn-receipt-tokens", projectId] as const,
  /** One custody wallet's Earn holdings, for its receipt-token balance rows. */
  walletHoldings: (projectId: string, custodyWalletId: string) =>
    ["dashboard-earn-wallet-holdings", projectId, custodyWalletId] as const,
};

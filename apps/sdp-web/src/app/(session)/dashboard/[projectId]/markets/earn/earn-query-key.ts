export const earnQueryKeys = {
  operationProgress: () => "dashboard-earn-operation-progress",
  operationsPaging: () => "dashboard-earn-operations-paging",
  operations: () => "dashboard-earn-core-operations",
  operation: (id: string) => ["dashboard-earn-operation", id] as const,
  strategies: ({ cluster }: { cluster: string }) => ["dashboard-earn-strategies", cluster] as const,
  vaultPositions: () => "dashboard-earn-vault-positions",
  fundingWallets: () => "dashboard-earn-funding-wallets",
};

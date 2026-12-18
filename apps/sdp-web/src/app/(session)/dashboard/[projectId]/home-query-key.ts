export const homeQueryKeys = {
  volume: () => "dashboard-home-volume",
  /** Keyed to the page's server read, so a later visit never starts from an earlier one's cache. */
  balances: ({ readAtMs }: { readAtMs: number }) => ["dashboard-home-balances", readAtMs] as const,
  network: () => "dashboard-home-network",
};

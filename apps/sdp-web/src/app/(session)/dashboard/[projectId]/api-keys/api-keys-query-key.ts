export const apiKeysQueryKeys = {
  list: () => "dashboard-api-keys",
  detail: (keyId: string) => ["dashboard-api-key", keyId] as const,
};

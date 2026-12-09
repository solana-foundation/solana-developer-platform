import type { ApiKeyDetail } from "@/app/(session)/dashboard/[projectId]/api-keys/api-keys.data";

/**
 * An active Sandbox key on every wallet, as the API answers it; a list row is the same key less
 * its detail fields.
 *
 * @param overrides - The fields a case varies.
 */
export function testApiKey(overrides: Partial<ApiKeyDetail>): ApiKeyDetail {
  return {
    id: "key_1",
    name: "Payouts worker",
    keyPrefix: "sf_test_pay",
    grants: ["transfers.read"],
    environment: "sandbox",
    status: "active",
    walletScope: "all",
    walletIds: [],
    lastUsedAt: null,
    expiresAt: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    description: null,
    allowedIps: null,
    ...overrides,
  };
}

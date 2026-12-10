import { isAction } from "@sdp/types/actions";
import { API_KEY_STATUSES, API_KEY_WALLET_SCOPES, SDP_ENVIRONMENTS } from "@sdp/types/api-keys";
import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import { z } from "zod";
import { paymentsWalletsResponseSchema } from "@/app/(session)/dashboard/[projectId]/payments/payments-page.data";
import { dashboardFetch } from "@/lib/dashboard-fetch";
import type { SdpApiClient } from "@/lib/sdp-api";

const timestampSchema = z.string().transform((value, ctx) => {
  const timestampMs = parseStoredTimestamp(value);
  if (Number.isNaN(timestampMs)) {
    ctx.addIssue({ code: "custom", message: "Unreadable timestamp" });
    return z.NEVER;
  }
  return new Date(timestampMs).toISOString();
});

const apiKeyListItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  keyPrefix: z.string(),
  grants: z.array(z.string().refine(isAction, "Unknown action")),
  environment: z.enum(SDP_ENVIRONMENTS),
  status: z.enum(API_KEY_STATUSES),
  walletScope: z.enum(API_KEY_WALLET_SCOPES),
  walletIds: z.array(z.string()),
  lastUsedAt: timestampSchema.nullable(),
  expiresAt: timestampSchema.nullable(),
  createdAt: timestampSchema,
});

export const apiKeyDetailSchema = apiKeyListItemSchema.extend({
  allowedIps: z.array(z.string()).nullable(),
});

export const apiKeyListSchema = z.object({ apiKeys: z.array(apiKeyListItemSchema) });

export type ApiKeyListItem = z.infer<typeof apiKeyListItemSchema>;
export type ApiKeyDetail = z.infer<typeof apiKeyDetailSchema>;

export const API_KEYS_ROUTE = "/api/dashboard/api-keys";
export const API_KEYS_PAGE_PATH = "/dashboard/api-keys";

export function apiKeyRoute(keyId: string): string {
  return `${API_KEYS_ROUTE}/${encodeURIComponent(keyId)}`;
}

export async function fetchApiKeysClient(): Promise<ApiKeyListItem[]> {
  const result = await dashboardFetch<unknown>(API_KEYS_ROUTE);
  if (!result.ok) throw new Error(result.error);
  return z.object({ data: apiKeyListSchema }).parse(result.data).data.apiKeys;
}

export async function fetchApiKeyWalletsClient(): Promise<PaymentsDashboardWallet[]> {
  const result = await dashboardFetch<unknown>("/api/dashboard/wallets");
  if (!result.ok) throw new Error(result.error);
  return paymentsWalletsResponseSchema.parse(result.data).data.wallets;
}

export async function fetchApiKeyClient(keyId: string): Promise<ApiKeyDetail> {
  const result = await dashboardFetch<unknown>(apiKeyRoute(keyId));
  if (!result.ok) throw new Error(result.error);
  return z.object({ data: apiKeyDetailSchema }).parse(result.data).data;
}

export async function fetchApiKey(
  client: SdpApiClient,
  keyId: string
): Promise<ApiKeyDetail | null> {
  const response = await client.request(`/v1/api-keys/${encodeURIComponent(keyId)}`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Unable to load API key (${response.status})`);
  return z.object({ data: apiKeyDetailSchema }).parse(await response.json()).data;
}

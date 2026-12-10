import { apiKeyMayPerform, isAction } from "@sdp/types/actions";
import { API_KEY_STATUSES } from "@sdp/types/api-keys";
import { z } from "zod";
import { custodyConnectionPageOpens } from "@/lib/custody-connection-page.server";
import { createSdpApiClient } from "@/lib/sdp-api";
import { findPublicSdpApiBaseUrl } from "@/lib/sdp-api-base-url";
import { loadEarnProviderAccess } from "./earn-provider-access.server";
import { EarnWorkspace } from "./earn-workspace";

/** Provider access is organization-scoped and must be resolved per request. */
export const dynamic = "force-dynamic";

const apiKeysSchema = z.object({
  apiKeys: z.array(
    z.object({
      status: z.enum(API_KEY_STATUSES),
      grants: z.array(z.string()),
      expiresAt: z.iso.datetime({ offset: true }).nullable(),
      rotationDeadline: z.iso.datetime({ offset: true }).nullable(),
    })
  ),
});

async function hasActiveEarnApiKey(): Promise<boolean | null> {
  try {
    const client = await createSdpApiClient();
    const { apiKeys } = apiKeysSchema.parse(
      await client.fetch<unknown>("/v1/api-keys", { signal: AbortSignal.timeout(3_000) })
    );
    const now = Date.now();
    return apiKeys.some(
      ({ status, grants, expiresAt, rotationDeadline }) =>
        status === "active" &&
        // Execute already covers Read under the API action policy.
        apiKeyMayPerform(grants.filter(isAction), "earn.execute") &&
        (expiresAt === null || Date.parse(expiresAt) > now) &&
        (rotationDeadline === null || Date.parse(rotationDeadline) > now)
    );
  } catch {
    // A failed read cannot establish that the project needs a key.
    return null;
  }
}

/** Resolve the shared server inputs once so the Earn tabs can switch in the browser. */
export default async function EarnPage() {
  const [providerAccess, hasEarnApiKey, canImportFireblocks] = await Promise.all([
    loadEarnProviderAccess(),
    hasActiveEarnApiKey(),
    custodyConnectionPageOpens("fireblocks"),
  ]);
  // The guide's snippet is copied into a partner's codebase, so it names only an address their
  // environment can reach: `SDP_API_BASE_URL` may resolve just inside ours (e.g.
  // `http://sdp-api:8787` in the self-hosted compose).
  const apiBaseUrl = findPublicSdpApiBaseUrl({
    NEXT_PUBLIC_SDP_API_BASE_URL: process.env.NEXT_PUBLIC_SDP_API_BASE_URL,
    NEXT_PUBLIC_API_BASE_URL: process.env.NEXT_PUBLIC_API_BASE_URL,
  });
  return (
    <EarnWorkspace
      apiBaseUrl={apiBaseUrl}
      canImportFireblocks={canImportFireblocks}
      hasEarnApiKey={hasEarnApiKey}
      providerAccess={providerAccess}
    />
  );
}

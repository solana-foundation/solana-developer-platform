import { parseStoredTimestamp } from "@sdp/types/timestamps";
import { cache } from "react";
import { z } from "zod";
import type { QuickStartStatus } from "./dashboard-quick-start";
import { PROJECT_HEADER_NAME } from "./project-cookie";
import {
  createOrgSdpApiClient,
  createSdpApiClient,
  listSdpProjects,
  requestOnboardingStatus,
} from "./sdp-api";

// Only the fields the guide reads: the rest of each response is not its business.
const onboardingStatusSchema = z.object({
  linked: z.boolean(),
  setup: z.object({ canManage: z.boolean() }).nullish(),
});
const apiKeysSchema = z.object({
  apiKeys: z.array(z.object({ lastUsedAt: z.string().nullable() })),
});
// The list the open project's Wallets page shows, without balances.
const walletsSchema = z.object({ wallets: z.array(z.object({ walletId: z.string() })) });

function latestTimestamp(values: readonly (string | null)[]): string | null {
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (value === null) continue;
    const time = parseStoredTimestamp(value);
    if (time > latestMs) latestMs = time;
  }
  return Number.isFinite(latestMs) ? new Date(latestMs).toISOString() : null;
}

/**
 * The setup signals the quick start is built from, or null when the viewer cannot manage setup
 * or the status is unknown. Unknown is not new: a status failure must not flash a guide.
 */
export const loadQuickStartStatus = cache(async (): Promise<QuickStartStatus | null> => {
  try {
    // Shared with the page's own gates: one onboarding read per request.
    const status = onboardingStatusSchema.parse(await requestOnboardingStatus());
    if (!status.linked || !status.setup?.canManage) return null;
    const [client, projectClient] = await Promise.all([
      createOrgSdpApiClient(),
      createSdpApiClient(),
    ]);
    const signal = AbortSignal.timeout(10_000);

    // A first call can come from a key in any project, not only the default sandbox.
    const projects = await listSdpProjects();
    if (projects.length === 0) return null;
    const [keys, wallets] = await Promise.all([
      Promise.allSettled(
        projects.map((project) =>
          client
            .fetch<unknown>("/v1/api-keys", {
              headers: { [PROJECT_HEADER_NAME]: project.id },
              signal,
            })
            .then((body) => apiKeysSchema.parse(body))
        )
      ),
      // The wallet step links into the open project, so it reads that project's wallets.
      projectClient
        .fetch<unknown>("/v1/wallets", { signal })
        .then((body) => walletsSchema.parse(body)),
    ]);
    const apiKeys = keys.flatMap((result) =>
      result.status === "fulfilled" ? result.value.apiKeys : []
    );
    if (apiKeys.length === 0 && keys.some((result) => result.status === "rejected")) return null;

    return {
      hasWallet: wallets.wallets.length > 0,
      apiKeyCount: apiKeys.length,
      lastCallAt: latestTimestamp(apiKeys.map((key) => key.lastUsedAt)),
    };
  } catch {
    return null;
  }
});

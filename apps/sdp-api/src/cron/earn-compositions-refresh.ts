import { EARN_PROVIDER_CLIENTS } from "@sdp/earn";
import { supportsComposition } from "@sdp/earn/capabilities";
import type { EarnCompositionProvider } from "@sdp/earn/types";
import { SDP_ENVIRONMENTS, type SdpEnvironment } from "@sdp/types/api-keys";
import { EARN_COMPOSITION_REFRESH_MINUTES } from "@sdp/types/earn-composition";
import { getDb } from "@/db/client";
import {
  createEarnCompositionsRepository,
  type EarnCompositionsRepository,
} from "@/db/repositories/earn-compositions.repository";
import { isEarnServed } from "@/lib/private-preview";
import { environmentAllowed } from "@/lib/production-entitlement";
import { getLogger } from "@/runtime/logger";
import { logVendorCallFailure } from "@/runtime/vendor-calls";
import type { Env } from "@/types/env";
import { defineCron } from "./define-cron";
import { whileEarnServed } from "./earn-served";

/** At most six concurrent HTTP reads; only admitted vaults, never the full provider registry. */
export async function refreshProviderCompositions(
  repo: EarnCompositionsRepository,
  client: EarnCompositionProvider,
  environments: readonly SdpEnvironment[]
): Promise<void> {
  const claims = await repo.claim(client.provider, environments, client.compositionClusters);
  const pending = claims.values();
  await Promise.all(
    Array.from({ length: Math.min(6, claims.length) }, async () => {
      for (const claim of pending) {
        const startedAt = Date.now();
        try {
          const composition = await client.readStrategyComposition(claim.provider_reference);
          await repo.save(client.provider, claim, {
            ...composition,
            fetchedAt: new Date().toISOString(),
          });
        } catch (error) {
          logVendorCallFailure(client.provider, "readStrategyComposition", error, startedAt);
          getLogger().error(
            {
              provider: client.provider,
              providerReference: claim.provider_reference,
              hostCluster: claim.host_cluster,
              error,
            },
            "Earn vault composition refresh failed; retaining previous snapshot"
          );
        }
      }
    })
  );
}

async function refreshEarnCompositions(env: Env): Promise<void> {
  const repo = createEarnCompositionsRepository(getDb(env));
  const environments = SDP_ENVIRONMENTS.filter((environment) =>
    environmentAllowed(env, environment)
  );
  for (const client of Object.values(EARN_PROVIDER_CLIENTS)) {
    if (supportsComposition(client)) await refreshProviderCompositions(repo, client, environments);
  }
}

export const earnCompositionsRefreshCron = defineCron({
  name: "refresh-earn-compositions",
  // One cron step per refresh interval, so a claim's five-minute slot is
  // exactly one run: the schedule cannot drift from the constant it matches.
  schedule: `*/${EARN_COMPOSITION_REFRESH_MINUTES} * * * *`,
  // Public HTTP reads need no cluster scope. A vault and its preview share one snapshot.
  scope: "global",
  effect: "observes",
  enabled: isEarnServed,
  run: whileEarnServed("refresh-earn-compositions", refreshEarnCompositions),
});

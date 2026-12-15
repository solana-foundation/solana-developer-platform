import { setTimeout as sleep } from "node:timers/promises";
import { IDENTITY_TOKEN_REFETCH_AFTER_SECONDS } from "@sdp/metadata-server/caller";
import { createGoogleIdentityKeys } from "@sdp/metadata-server/receiver";
import { SOLANA_CLUSTERS } from "@sdp/types/well-known-tokens";
import { z } from "zod";
import { gcpProjectIdSchema, secretPrefixSchema } from "./credentials/ref";
import { createSecretManagerStore, hostProjectNumber } from "./credentials/secret-manager";
import { logger } from "./logger";
import { googleCaller } from "./middleware";
import { startSafeProxy } from "./runtime";
import { positiveInteger, readEnv } from "./utils";

// The deployed entry and the only one bundled into the image. It runs on Cloud Run only and
// holds credentials in Secret Manager; the local entry is src/local.ts.

const IDENTITY_TOKEN_LIFETIME_SECONDS = 3600;

// Direct VPC egress can take minutes to come up. Cloud Run's startup probe
// owns the deadline. Keep retrying one fetch at a time until then.
async function loadGoogleIdentityKeys(
  keys: ReturnType<typeof createGoogleIdentityKeys>,
  signal: AbortSignal
): Promise<void> {
  let delayMs = 2_000;
  for (let attempt = 1; !signal.aborted; attempt++) {
    try {
      await keys.reload();
    } catch (error) {
      if (signal.aborted) return;
      logger.warn(
        {
          severity: "WARNING",
          attempt,
          retry_in_ms: delayMs,
          error: error instanceof Error ? error.name : "unknown",
        },
        "sdp_safe_proxy_identity_keys_retry"
      );
      await sleep(delayMs, undefined, { signal });
      delayMs = Math.min(delayMs * 2, 16_000);
      continue;
    }
    if (attempt > 1) {
      logger.info({ severity: "INFO", attempt }, "sdp_safe_proxy_identity_keys_recovered");
    }
    return;
  }
}

await startSafeProxy(async () => {
  const cloud = readEnv({
    K_SERVICE: z.string().min(1),
    PORT: positiveInteger,
    K_REVISION: z.string().min(1),
    SDP_BUILD_SHA: z.string().min(1),
    SAFE_PROXY_ALLOWED_CLUSTERS: z
      .string()
      .transform((value) => value.split(","))
      .pipe(z.array(z.enum(SOLANA_CLUSTERS)).min(1)),
    SAFE_PROXY_AUDIENCE: z.url({ protocol: /^https$/ }),
    SAFE_PROXY_API_CALLER: z.email(),
    SAFE_PROXY_CRON_CALLER: z.email(),
    SAFE_PROXY_MAX_TOKEN_AGE_SECONDS: positiveInteger
      .gt(IDENTITY_TOKEN_REFETCH_AFTER_SECONDS)
      .max(IDENTITY_TOKEN_LIFETIME_SECONDS),
    GCP_SECRET_MANAGER_PROJECT_ID: gcpProjectIdSchema,
    GCP_SECRET_MANAGER_SECRET_PREFIX: secretPrefixSchema,
  });
  if (cloud.SAFE_PROXY_API_CALLER === cloud.SAFE_PROXY_CRON_CALLER) {
    throw new Error("invalid settings: SAFE_PROXY_CRON_CALLER");
  }
  const projectNumber = await hostProjectNumber(cloud.GCP_SECRET_MANAGER_PROJECT_ID, fetch);
  const keys = createGoogleIdentityKeys();
  return {
    loadCallerKeys: (signal) => loadGoogleIdentityKeys(keys, signal),
    allowedClusters: cloud.SAFE_PROXY_ALLOWED_CLUSTERS,
    caller: googleCaller({
      audience: cloud.SAFE_PROXY_AUDIENCE,
      keys,
      maxTokenAgeSeconds: cloud.SAFE_PROXY_MAX_TOKEN_AGE_SECONDS,
      callerEmails: { api: cloud.SAFE_PROXY_API_CALLER, cron: cloud.SAFE_PROXY_CRON_CALLER },
    }),
    listensOn: { port: cloud.PORT },
    build: { revision: cloud.K_REVISION, commit: cloud.SDP_BUILD_SHA },
    credentialStore: createSecretManagerStore({
      location: {
        projectId: cloud.GCP_SECRET_MANAGER_PROJECT_ID,
        secretPrefix: cloud.GCP_SECRET_MANAGER_SECRET_PREFIX,
      },
      projectNumber,
      fetch,
      now: Date.now,
    }),
  };
});

import { setTimeout as sleep } from "node:timers/promises";
import { IDENTITY_TOKEN_REFETCH_AFTER_SECONDS } from "@sdp/metadata-server/caller";
import { createGoogleIdentityKeys } from "@sdp/metadata-server/receiver";
import { z } from "zod";
import {
  checkPlatformCredentials,
  isRetryablePlatformRead,
  loadPlatformCredentials,
  readPlatformPins,
} from "./credentials/platform";
import { gcpProjectIdSchema, secretPrefixSchema } from "./credentials/ref";
import {
  createPinnedSecretReader,
  createSecretManagerStore,
  hostProjectNumber,
} from "./credentials/secret-manager";
import { CredentialStoreError } from "./credentials/store";
import { logger } from "./logger";
import { googleCaller } from "./middleware";
import type { PlatformCredentials } from "./provider-auth";
import { type Started, startSafeProxy } from "./runtime";
import { positiveInteger, readEnv } from "./utils";

// The deployed entry and the only one bundled into the image. It runs on Cloud Run only and
// holds credentials in Secret Manager; the local entry is src/local.ts.

const IDENTITY_TOKEN_LIFETIME_SECONDS = 3600;

// Direct VPC egress can take minutes to come up. Cloud Run's startup probe
// owns the deadline. Keep retrying one fetch at a time until then.
async function untilLoaded<T>(
  event: string,
  load: () => Promise<T>,
  retryable: (error: unknown) => boolean,
  signal: AbortSignal
): Promise<T> {
  let delayMs = 2_000;
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    try {
      const loaded = await load();
      if (attempt > 1) logger.info({ severity: "INFO", attempt }, `${event}_recovered`);
      return loaded;
    } catch (error) {
      if (signal.aborted || !retryable(error)) throw error;
      logger.warn(
        {
          severity: "WARNING",
          attempt,
          retry_in_ms: delayMs,
          error: error instanceof Error ? error.name : "unknown",
          store_cause: error instanceof CredentialStoreError ? error.storeCause : null,
        },
        `${event}_retry`
      );
      await sleep(delayMs, undefined, { signal });
      delayMs = Math.min(delayMs * 2, 16_000);
    }
  }
}

await startSafeProxy(async () => {
  const cloud = readEnv({
    K_SERVICE: z.string().min(1),
    PORT: positiveInteger,
    K_REVISION: z.string().min(1),
    SDP_BUILD_SHA: z.string().min(1),
    SAFE_PROXY_AUDIENCE: z.url({ protocol: /^https$/ }),
    SAFE_PROXY_API_CALLER: z.email(),
    SAFE_PROXY_CRON_CALLER: z.email(),
    SAFE_PROXY_MAX_TOKEN_AGE_SECONDS: positiveInteger
      .gt(IDENTITY_TOKEN_REFETCH_AFTER_SECONDS)
      .max(IDENTITY_TOKEN_LIFETIME_SECONDS),
    GCP_SECRET_MANAGER_PROJECT_ID: gcpProjectIdSchema,
    GCP_SECRET_MANAGER_SECRET_PREFIX: secretPrefixSchema,
    SAFE_PROXY_PROVIDER_TIMEOUT_MS: positiveInteger,
  });
  if (cloud.SAFE_PROXY_API_CALLER === cloud.SAFE_PROXY_CRON_CALLER) {
    throw new Error("invalid settings: SAFE_PROXY_CRON_CALLER");
  }
  const projectNumber = await hostProjectNumber(cloud.GCP_SECRET_MANAGER_PROJECT_ID, fetch);
  const pins = readPlatformPins(cloud.GCP_SECRET_MANAGER_PROJECT_ID);
  const readPinned = createPinnedSecretReader({ projectNumber, fetch, now: Date.now });
  const keys = createGoogleIdentityKeys();

  async function loadPlatform(signal: AbortSignal): Promise<PlatformCredentials> {
    const platform = await untilLoaded(
      "sdp_safe_proxy_platform_credentials",
      () => loadPlatformCredentials(pins, readPinned, signal),
      isRetryablePlatformRead,
      signal
    );
    await checkPlatformCredentials(platform, cloud.SAFE_PROXY_PROVIDER_TIMEOUT_MS, fetch);
    return platform;
  }

  async function startup(signal: AbortSignal): Promise<Started> {
    const [platform] = await Promise.all([
      loadPlatform(signal),
      untilLoaded(
        "sdp_safe_proxy_identity_keys",
        () => keys.reload(),
        () => true,
        signal
      ),
    ]);
    return { platform };
  }

  return {
    startup,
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

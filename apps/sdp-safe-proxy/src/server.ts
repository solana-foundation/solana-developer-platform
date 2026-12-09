import { setTimeout as sleep } from "node:timers/promises";
import { IDENTITY_TOKEN_REFETCH_AFTER_SECONDS } from "@sdp/metadata-server/caller";
import { createGoogleIdentityKeys } from "@sdp/metadata-server/receiver";
import { z } from "zod";
import { gcpProjectIdSchema, secretPrefixSchema } from "./credentials/ref";
import { createSecretManagerStore, hostProjectNumber } from "./credentials/secret-manager";
import { googleCaller } from "./middleware";
import { startSafeProxy } from "./runtime";
import { positiveInteger, readEnv } from "./utils";

// The deployed entry and the only one bundled into the image. It runs on Cloud Run only and
// holds credentials in Secret Manager; the local entry is src/local.ts.

const IDENTITY_TOKEN_LIFETIME_SECONDS = 3600;

// Direct VPC egress can take time to come up. With JOSE's 5-second fetch
// timeout, the attempts and waits fit within the Cloud Run startup probe window.
const GOOGLE_KEY_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 16_000] as const;

async function loadGoogleIdentityKeys() {
  const keys = createGoogleIdentityKeys();
  for (const delayMs of GOOGLE_KEY_RETRY_DELAYS_MS) {
    try {
      await keys.reload();
      return keys;
    } catch {
      await sleep(delayMs);
    }
  }
  await keys.reload();
  return keys;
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
  });
  if (cloud.SAFE_PROXY_API_CALLER === cloud.SAFE_PROXY_CRON_CALLER) {
    throw new Error("invalid settings: SAFE_PROXY_CRON_CALLER");
  }
  const projectNumber = await hostProjectNumber(cloud.GCP_SECRET_MANAGER_PROJECT_ID, fetch);
  const keys = await loadGoogleIdentityKeys();
  return {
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

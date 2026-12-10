import { setTimeout as sleep } from "node:timers/promises";
import { serve } from "@hono/node-server";
import { IDENTITY_TOKEN_REFETCH_AFTER_SECONDS } from "@sdp/metadata-server/caller";
import { createGoogleIdentityKeys } from "@sdp/metadata-server/receiver";
import { SDP_RELEASE_CHANNEL_NAMES } from "@sdp/types/release-channels";
import { importPKCS8 } from "jose";
import { z } from "zod";
import { createApp } from "./app";
import { googleCaller, localCaller } from "./middleware";
import { inReleaseChannel, positiveInteger, readEnv } from "./utils";

const IDENTITY_TOKEN_LIFETIME_SECONDS = 3600;

// Direct VPC egress can take time to come up. With JOSE's 5-second fetch
// timeout, the attempts and waits fit within the Cloud Run startup probe window.
const GOOGLE_KEY_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 16_000] as const;

const env = readEnv({
  SDP_RELEASE_CHANNEL: z.enum(SDP_RELEASE_CHANNEL_NAMES),
  SAFE_PROXY_PROVIDER_TIMEOUT_MS: positiveInteger,
});

async function fireblocksCredentials() {
  const fireblocks = readEnv({
    FIREBLOCKS_API_KEY: z.string().min(1),
    FIREBLOCKS_API_SECRET: z
      .string()
      .min(1)
      .transform((key) => key.replace(/\\n/g, "\n").trim()),
  });
  return {
    apiKey: fireblocks.FIREBLOCKS_API_KEY,
    privateKey: await importPKCS8(fireblocks.FIREBLOCKS_API_SECRET, "RS256"),
  };
}

function privyCredentials() {
  const privy = readEnv({ PRIVY_APP_ID: z.string().min(1), PRIVY_APP_SECRET: z.string().min(1) });
  return { appId: privy.PRIVY_APP_ID, appSecret: privy.PRIVY_APP_SECRET };
}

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

async function cloudRun() {
  const cloud = readEnv({
    PORT: positiveInteger,
    K_REVISION: z.string().min(1),
    SDP_BUILD_SHA: z.string().min(1),
    SAFE_PROXY_AUDIENCE: z.url({ protocol: /^https$/ }),
    SAFE_PROXY_API_CALLER: z.email(),
    SAFE_PROXY_CRON_CALLER: z.email(),
    SAFE_PROXY_MAX_TOKEN_AGE_SECONDS: positiveInteger
      .gt(IDENTITY_TOKEN_REFETCH_AFTER_SECONDS)
      .max(IDENTITY_TOKEN_LIFETIME_SECONDS),
  });
  if (cloud.SAFE_PROXY_API_CALLER === cloud.SAFE_PROXY_CRON_CALLER) {
    throw new Error("invalid settings: SAFE_PROXY_CRON_CALLER");
  }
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
  };
}

function local() {
  const { SDP_SAFE_PROXY_PORT: port } = readEnv({ SDP_SAFE_PROXY_PORT: positiveInteger });
  const listensOn = { hostname: "127.0.0.1", port };
  return {
    caller: localCaller(listensOn),
    listensOn,
    build: { revision: "local", commit: "local" },
  };
}

const runtime = process.env.K_SERVICE === undefined ? local() : await cloudRun();

const app = createApp({
  caller: runtime.caller,
  credentials: {
    fireblocks: inReleaseChannel("fireblocks") ? await fireblocksCredentials() : null,
    privy: inReleaseChannel("privy") ? privyCredentials() : null,
  },
  providerTimeoutMs: env.SAFE_PROXY_PROVIDER_TIMEOUT_MS,
  build: runtime.build,
});

const server = serve({ fetch: app.fetch, ...runtime.listensOn });
process.on("SIGTERM", () => server.close());

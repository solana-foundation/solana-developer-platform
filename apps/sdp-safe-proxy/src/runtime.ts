import { serve } from "@hono/node-server";
import { SDP_RELEASE_CHANNEL_NAMES } from "@sdp/types/release-channels";
import type { MiddlewareHandler } from "hono";
import { importPKCS8 } from "jose";
import { z } from "zod";
import { createApp } from "./app";
import type { CredentialStore } from "./credentials/store";
import type { AppEnv } from "./middleware";
import type { FireblocksCredential, PrivyCredential } from "./provider-auth";
import { inReleaseChannel, positiveInteger, readEnv } from "./utils";

/** What an entry point decides: who may call, where it listens, and which credential store it holds. */
export interface Runtime {
  caller: MiddlewareHandler<AppEnv>;
  listensOn: { port: number; hostname?: string };
  build: { revision: string; commit: string };
  credentialStore: CredentialStore;
}

async function fireblocksCredentials(): Promise<FireblocksCredential> {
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

function privyCredentials(): PrivyCredential {
  const privy = readEnv({ PRIVY_APP_ID: z.string().min(1), PRIVY_APP_SECRET: z.string().min(1) });
  return { appId: privy.PRIVY_APP_ID, appSecret: privy.PRIVY_APP_SECRET };
}

export async function startSafeProxy(runtime: () => Promise<Runtime>): Promise<void> {
  const env = readEnv({
    SDP_RELEASE_CHANNEL: z.enum(SDP_RELEASE_CHANNEL_NAMES),
    SAFE_PROXY_PROVIDER_TIMEOUT_MS: positiveInteger,
  });
  const started = await runtime();

  const app = createApp({
    caller: started.caller,
    credentials: {
      fireblocks: inReleaseChannel("fireblocks", "managed") ? await fireblocksCredentials() : null,
      privy: inReleaseChannel("privy", "managed") ? privyCredentials() : null,
    },
    credentialStore: started.credentialStore,
    providerTimeoutMs: env.SAFE_PROXY_PROVIDER_TIMEOUT_MS,
    build: started.build,
  });

  const server = serve({ fetch: app.fetch, ...started.listensOn });
  process.on("SIGTERM", () => server.close());
}

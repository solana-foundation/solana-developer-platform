import { serve } from "@hono/node-server";
import { SDP_RELEASE_CHANNEL_NAMES } from "@sdp/types/release-channels";
import type { MiddlewareHandler } from "hono";
import { z } from "zod";
import { createApp } from "./app";
import type { CredentialStore } from "./credentials/store";
import type { AppEnv } from "./middleware";
import type { PlatformCredentials } from "./provider-auth";
import { positiveInteger, readEnv } from "./utils";

export interface Started {
  platform: PlatformCredentials;
}

/** What an entry point decides: who may call, where it listens, and which credential store it holds. */
export interface Runtime {
  startup: (signal: AbortSignal) => Promise<Started>;
  caller: MiddlewareHandler<AppEnv>;
  listensOn: { port: number; hostname?: string };
  build: { revision: string; commit: string };
  credentialStore: CredentialStore;
}

type Startup = { status: "starting" } | { status: "ready"; platform: PlatformCredentials };

export async function startSafeProxy(createRuntime: () => Promise<Runtime>): Promise<void> {
  const env = readEnv({
    SDP_RELEASE_CHANNEL: z.enum(SDP_RELEASE_CHANNEL_NAMES),
    SAFE_PROXY_PROVIDER_TIMEOUT_MS: positiveInteger,
  });
  const runtime = await createRuntime();

  let startup: Startup = { status: "starting" };
  const app = createApp({
    isReady: () => startup.status === "ready",
    caller: runtime.caller,
    platformCredentials: () => {
      switch (startup.status) {
        case "starting":
          throw new Error("platform credentials are not loaded");
        case "ready":
          return startup.platform;
        default: {
          const unreachable: never = startup;
          return unreachable;
        }
      }
    },
    credentialStore: runtime.credentialStore,
    providerTimeoutMs: env.SAFE_PROXY_PROVIDER_TIMEOUT_MS,
    build: runtime.build,
  });

  const server = serve({ fetch: app.fetch, ...runtime.listensOn });
  const shutdown = new AbortController();
  process.once("SIGTERM", () => {
    shutdown.abort();
    server.close();
  });

  try {
    const { platform } = await runtime.startup(shutdown.signal);
    if (!shutdown.signal.aborted) startup = { status: "ready", platform };
  } catch (error) {
    if (!shutdown.signal.aborted) throw error;
  }
}

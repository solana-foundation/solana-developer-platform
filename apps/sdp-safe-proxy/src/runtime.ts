import { serve } from "@hono/node-server";
import { SDP_RELEASE_CHANNEL_NAMES } from "@sdp/types/release-channels";
import type { MiddlewareHandler } from "hono";
import { z } from "zod";
import { createApp } from "./app";
import type { CredentialStore } from "./credentials/store";
import type { AppEnv } from "./middleware";
import type { PlatformCredentials } from "./provider-auth";
import { positiveInteger, readEnv } from "./utils";

/** What an entry point decides: who may call, where it listens, and which credential store it holds. */
export interface Runtime {
  loadCallerKeys: ((signal: AbortSignal) => Promise<void>) | null;
  loadPlatformCredentials: (signal: AbortSignal) => Promise<PlatformCredentials>;
  caller: MiddlewareHandler<AppEnv>;
  listensOn: { port: number; hostname?: string };
  build: { revision: string; commit: string };
  credentialStore: CredentialStore;
}

type Startup = { status: "starting" } | { status: "ready"; platform: PlatformCredentials };

export async function startSafeProxy(runtime: () => Promise<Runtime>): Promise<void> {
  const env = readEnv({
    SDP_RELEASE_CHANNEL: z.enum(SDP_RELEASE_CHANNEL_NAMES),
    SAFE_PROXY_PROVIDER_TIMEOUT_MS: positiveInteger,
  });
  const started = await runtime();

  let startup: Startup = { status: "starting" };
  const app = createApp({
    isReady: () => startup.status === "ready",
    caller: started.caller,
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
    credentialStore: started.credentialStore,
    providerTimeoutMs: env.SAFE_PROXY_PROVIDER_TIMEOUT_MS,
    build: started.build,
  });

  const server = serve({ fetch: app.fetch, ...started.listensOn });
  const shutdown = new AbortController();
  process.once("SIGTERM", () => {
    shutdown.abort();
    server.close();
  });

  try {
    const [platform] = await Promise.all([
      started.loadPlatformCredentials(shutdown.signal),
      started.loadCallerKeys?.(shutdown.signal),
    ]);
    if (!shutdown.signal.aborted) startup = { status: "ready", platform };
  } catch (error) {
    if (!shutdown.signal.aborted) throw error;
  }
}

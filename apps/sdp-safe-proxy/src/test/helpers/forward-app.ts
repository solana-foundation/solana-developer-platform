import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import type { TestContext } from "node:test";
import { CUSTODY_MODES } from "@sdp/types/custody";
import type { SdpReleaseChannel } from "@sdp/types/release-channels";
import { SAFE_PROXY_CALLERS, type SafeProxyCaller } from "@sdp/types/safe-proxy";
import { SOLANA_CLUSTERS } from "@sdp/types/well-known-tokens";
import { createLocalJWKSet, importPKCS8, type JWTVerifyGetKey, SignJWT } from "jose";
import { z } from "zod";
import { type AppDependencies, createApp } from "@/app";
import type { CredentialStore } from "@/credentials/store";
import { providerSchema } from "@/endpoints/match";
import { logger, type RequestLogEntry } from "@/logger";
import { googleCaller } from "@/middleware";
import type { PlatformCredentials } from "@/provider-auth";
import { EVERY_PROVIDER_CHANNEL } from "./release-channels";
import { useSetting } from "./settings";

const AUDIENCE = "https://safe-proxy.mock.invalid";
const CALLER_EMAILS = {
  api: "api@callers.mock.invalid",
  cron: "cron@callers.mock.invalid",
} as const satisfies Record<SafeProxyCaller, string>;

const callerKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const forgedKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const trustedKeys = createLocalJWKSet({
  keys: [{ ...callerKeys.publicKey.export({ format: "jwk" }), alg: "RS256" }],
});

const fireblocksKeys = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
export const FIREBLOCKS_PUBLIC_KEY_PEM = fireblocksKeys.publicKey;

export const PLATFORM_CREDENTIALS = {
  privy: {
    credential: { provider: "privy", privy: { appId: "app_7k2", appSecret: "sécret" } },
    key: { secretId: "sdp-platform-privy", version: 4 },
  },
  fireblocks: {
    credential: {
      provider: "fireblocks",
      fireblocks: {
        apiKey: "fireblocks-key-k4w",
        privateKey: await importPKCS8(fireblocksKeys.privateKey, "RS256"),
      },
    },
    key: { secretId: "sdp-platform-fireblocks", version: 2 },
  },
} as const satisfies PlatformCredentials;

export interface ProviderCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  redirect: RequestInit["redirect"];
}

const LogLine = z.strictObject({
  event: z.string(),
  severity: z.string(),
  request_id: z.string(),
  caller: z.enum(SAFE_PROXY_CALLERS).nullable(),
  provider: providerSchema.nullable(),
  cluster: z.enum(SOLANA_CLUSTERS).nullable(),
  endpoint: z.string().nullable(),
  custody_mode: z.enum(CUSTODY_MODES).nullable(),
  resource: z.record(z.string(), z.string()).nullable(),
  credential_id: z.string().nullable(),
  credential_version: z.number().nullable(),
  error: z.string().nullable(),
  store_cause: z.string().nullable(),
  status: z.number(),
  duration_ms: z.number(),
}) satisfies z.ZodType<RequestLogEntry>;

const LOG_LEVELS = ["info", "warn", "error"] as const;

export type LoggedLine = Omit<z.infer<typeof LogLine>, "duration_ms"> & {
  level: (typeof LOG_LEVELS)[number];
  message: string;
};

type IdentityToken = SafeProxyCaller | "stranger" | "forged";

const TOKEN_EMAILS = {
  ...CALLER_EMAILS,
  stranger: "stranger@callers.mock.invalid",
  forged: CALLER_EMAILS.api,
} as const satisfies Record<IdentityToken, string>;

export interface ForwardRequest {
  method?: string;
  token?: IdentityToken | null;
  headers?: Record<string, string>;
  body?: string;
}

export interface ForwardAppOptions {
  answer?: (call: ProviderCall) => Response | Promise<Response>;
  caller?: AppDependencies["caller"];
  keys?: JWTVerifyGetKey;
  releaseChannel?: SdpReleaseChannel;
  platformCredentials?: PlatformCredentials;
  credentialStore?: CredentialStore;
}

const unusedStore = (): never => assert.fail("this test app was given no credential store");
const NO_CREDENTIAL_STORE: CredentialStore = {
  create: unusedStore,
  addVersion: unusedStore,
  listVersions: unusedStore,
  read: unusedStore,
  versionOf: unusedStore,
  readFirst: unusedStore,
  changeVersionState: unusedStore,
};

async function identityToken(token: IdentityToken): Promise<string> {
  const issuedAt = Math.floor(Date.now() / 1000) - 42;
  return new SignJWT({ email: TOKEN_EMAILS[token], email_verified: true })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer("https://accounts.google.com")
    .setAudience(AUDIENCE)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + 3600)
    .sign(token === "forged" ? forgedKeys.privateKey : callerKeys.privateKey);
}

export function createForwardApp(t: TestContext, options: ForwardAppOptions = {}) {
  const calls: ProviderCall[] = [];
  const logged: LoggedLine[] = [];

  useSetting(t, "SDP_RELEASE_CHANNEL", options.releaseChannel ?? EVERY_PROVIDER_CHANNEL);
  const platform = options.platformCredentials ?? PLATFORM_CREDENTIALS;

  const provider: typeof fetch = async (input, init) => {
    assert.ok(init, "the provider call carries its options");
    const call: ProviderCall = {
      url: String(input),
      method: String(init.method),
      headers: Object.fromEntries(new Headers(init.headers)),
      body: init.body == null ? null : String(init.body),
      redirect: init.redirect,
    };
    calls.push(call);
    return (options.answer ?? (() => new Response('{"id":"wallet-1"}')))(call);
  };
  t.mock.method(globalThis, "fetch", provider);
  for (const level of LOG_LEVELS) {
    t.mock.method(logger, level, (fields: z.infer<typeof LogLine>, message: string) => {
      const { duration_ms, ...line } = LogLine.parse(fields);
      logged.push({ level, message, ...line });
    });
  }

  const app = createApp({
    isReady: () => true,
    caller:
      options.caller ??
      googleCaller({
        audience: AUDIENCE,
        keys: options.keys ?? trustedKeys,
        maxTokenAgeSeconds: 300,
        callerEmails: CALLER_EMAILS,
      }),
    platformCredentials: () => platform,
    credentialStore: options.credentialStore ?? NO_CREDENTIAL_STORE,
    providerTimeoutMs: 10_000,
    build: {
      revision: "sdp-safe-proxy-00042-q7z",
      commit: "3f9c2a7e5b1d4c8a9e0f6b2d7a1c5e3f8b4d9a0c",
    },
  });

  async function send(path: string, request: ForwardRequest = {}): Promise<Response> {
    const headers = new Headers({ "x-request-id": "req-7d1", ...request.headers });
    const token = request.token === undefined ? "api" : request.token;
    if (token !== null) headers.set("authorization", `Bearer ${await identityToken(token)}`);
    return app.request(path, { method: request.method ?? "GET", headers, body: request.body });
  }

  return { calls, logged, send };
}

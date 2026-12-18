import { FIREBLOCKS_SUPPORTED_ASSETS_PATH } from "@sdp/types/fireblocks";
import {
  SAFE_PROXY_CREDENTIAL_REF_HEADER,
  SAFE_PROXY_FIREBLOCKS_API_KEY_HEADER,
  SAFE_PROXY_FROM_PROVIDER_HEADER,
  type SafeProxyProvider,
} from "@sdp/types/safe-proxy";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { Hono, type HonoRequest, type MiddlewareHandler } from "hono";
import { CREDENTIAL_REQUEST_DEADLINE_MS, fromStore } from "@/credentials/failures";
import {
  credentialFromPayload,
  fireblocksApiKeySchema,
  generatedKeyCredential,
} from "@/credentials/payload";
import type { CredentialStore } from "@/credentials/store";
import { custodyModeAllowedOnCluster } from "@/deployment";
import type { AllowedEndpoint } from "@/endpoints/endpoint";
import { FireblocksAssets } from "@/endpoints/fireblocks/assets";
import {
  FIREBLOCKS_GENERATED_KEY_ENDPOINTS,
  FIREBLOCKS_TRANSFER,
} from "@/endpoints/fireblocks/routes";
import { matchEndpoint } from "@/endpoints/match";
import { badGateway, badRequest, credentialUnusable, forbidden, notFound } from "@/errors";
import type { RequestLogEntry } from "@/logger";
import { type AppEnv, bodyWithinLimit } from "@/middleware";
import { authHeaders, type ProviderCredential, type ProviderCredentials } from "@/provider-auth";
import { inReleaseChannel, providerTarget } from "@/utils";

type CredentialSource =
  | { mode: "managed" }
  | { mode: "byok"; stored: "credential"; ref: string }
  | { mode: "byok"; stored: "generated_key"; ref: string; apiKey: string };

function platformCredential(
  provider: SafeProxyProvider,
  credentials: ProviderCredentials
): ProviderCredential {
  switch (provider) {
    case "fireblocks": {
      if (credentials.fireblocks === null) throw new Error("Fireblocks credentials are not loaded");
      return { provider, fireblocks: credentials.fireblocks };
    }
    case "privy": {
      if (credentials.privy === null) throw new Error("Privy credentials are not loaded");
      return { provider, privy: credentials.privy };
    }
    default: {
      const unreachable: never = provider;
      return unreachable;
    }
  }
}

async function customerCredential(
  provider: SafeProxyProvider,
  cluster: SolanaCluster,
  store: CredentialStore,
  ref: string,
  requestLogEntry: RequestLogEntry
): Promise<ProviderCredential> {
  const payload = await fromStore(
    "forward",
    requestLogEntry,
    store.read(ref, AbortSignal.timeout(CREDENTIAL_REQUEST_DEADLINE_MS))
  );
  const credential = await credentialFromPayload(provider, cluster, payload);
  if (credential === null) throw credentialUnusable();
  return credential;
}

async function generatedKeyRequestCredential(
  store: CredentialStore,
  ref: string,
  apiKey: string,
  requestLogEntry: RequestLogEntry
): Promise<ProviderCredential> {
  const payload = await fromStore(
    "forward",
    requestLogEntry,
    store.read(ref, AbortSignal.timeout(CREDENTIAL_REQUEST_DEADLINE_MS))
  );
  const generated = generatedKeyCredential(payload, apiKey);
  switch (generated.kind) {
    case "credential":
      return generated.credential;
    case "not_generated_key":
      throw forbidden("api_key_header_not_allowed");
    case "unusable":
      throw credentialUnusable();
    default: {
      const unreachable: never = generated;
      return unreachable;
    }
  }
}

function byokCredential(
  source: Extract<CredentialSource, { mode: "byok" }>,
  provider: SafeProxyProvider,
  cluster: SolanaCluster,
  store: CredentialStore,
  requestLogEntry: RequestLogEntry
): Promise<ProviderCredential> {
  switch (source.stored) {
    case "credential":
      return customerCredential(provider, cluster, store, source.ref, requestLogEntry);
    case "generated_key":
      return generatedKeyRequestCredential(store, source.ref, source.apiKey, requestLogEntry);
    default: {
      const unreachable: never = source;
      return unreachable;
    }
  }
}

function credentialSource(
  credentialRef: string | undefined,
  apiKey: string | undefined,
  endpoint: AllowedEndpoint
): CredentialSource {
  if (apiKey === undefined) {
    return credentialRef === undefined
      ? { mode: "managed" }
      : { mode: "byok", stored: "credential", ref: credentialRef };
  }
  if (credentialRef === undefined || !FIREBLOCKS_GENERATED_KEY_ENDPOINTS.includes(endpoint)) {
    throw forbidden("api_key_header_not_allowed");
  }
  const parsed = fireblocksApiKeySchema.safeParse(apiKey);
  if (!parsed.success) throw badRequest("invalid_request");
  return { mode: "byok", stored: "generated_key", ref: credentialRef, apiKey: parsed.data };
}

function requireCustodyModeServed(
  provider: SafeProxyProvider,
  mode: CredentialSource["mode"],
  cluster: SolanaCluster
): void {
  if (!inReleaseChannel(provider, mode)) throw forbidden("provider_not_in_release_channel");
  if (!custodyModeAllowedOnCluster(mode, cluster)) {
    throw forbidden("custody_mode_not_allowed_on_cluster");
  }
}

interface ForwardOptions {
  caller: MiddlewareHandler<AppEnv>;
  credentials: ProviderCredentials;
  credentialStore: CredentialStore;
  providerTimeoutMs: number;
}

function loadCredential(
  options: ForwardOptions,
  source: CredentialSource,
  provider: SafeProxyProvider,
  cluster: SolanaCluster,
  requestLogEntry: RequestLogEntry
) {
  switch (source.mode) {
    case "managed":
      return platformCredential(provider, options.credentials);
    case "byok":
      return byokCredential(source, provider, cluster, options.credentialStore, requestLogEntry);
    default: {
      const unreachable: never = source;
      return unreachable;
    }
  }
}

async function forwardHeaders(
  req: HonoRequest,
  endpoint: AllowedEndpoint,
  credential: ProviderCredential,
  target: string,
  body: string
) {
  const headers = new Headers();
  for (const name of endpoint.requestHeaders) {
    const value = req.header(name);
    if (value !== undefined) headers.set(name, value);
  }
  if (body !== "") headers.set("content-type", "application/json");
  const auth = await authHeaders(credential, target, body);
  for (const [name, value] of Object.entries(auth)) headers.set(name, value);

  return headers;
}

function catalogueTicket(assets: FireblocksAssets, credential: ProviderCredential, target: string) {
  return credential.provider === "fireblocks" && target === FIREBLOCKS_SUPPORTED_ASSETS_PATH
    ? assets.ticket()
    : null;
}

export function forwardRoutes(options: ForwardOptions): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const assets = new FireblocksAssets();

  app.all("/:provider/:cluster/*", bodyWithinLimit, options.caller, async (c) => {
    const requestLogEntry = c.get("requestLogEntry");
    const caller = c.get("caller");
    requestLogEntry.caller = caller;

    const { provider, cluster } = c.req.param();
    const target = providerTarget(c.req.url, provider, cluster);
    if (target === null) throw notFound();
    const body = await c.req.text();

    const match = matchEndpoint({ provider, cluster, method: c.req.method, path: target, body });
    if (!match.allowed) throw forbidden(match.code);
    const { endpoint } = match;
    requestLogEntry.provider = match.provider;
    requestLogEntry.cluster = match.cluster;
    requestLogEntry.endpoint = `${endpoint.method} ${endpoint.path}`;
    requestLogEntry.resource = match.resource;

    const source = credentialSource(
      c.req.header(SAFE_PROXY_CREDENTIAL_REF_HEADER),
      c.req.header(SAFE_PROXY_FIREBLOCKS_API_KEY_HEADER),
      endpoint
    );
    requestLogEntry.custody_mode = source.mode;
    if (source.mode === "byok") {
      const version = options.credentialStore.versionOf(source.ref);
      if (version !== null) {
        requestLogEntry.credential_id = version.credentialId;
        requestLogEntry.credential_version = version.version;
      }
    }
    requireCustodyModeServed(match.provider, source.mode, match.cluster);
    if (!endpoint.callers.includes(caller)) throw forbidden("caller_not_allowed");
    const credential = await loadCredential(
      options,
      source,
      match.provider,
      match.cluster,
      requestLogEntry
    );
    const workspace = {
      host: match.host,
      cluster: match.cluster,
      versionRef: source.mode === "byok" ? source.ref : null,
    };
    const signal = AbortSignal.timeout(options.providerTimeoutMs);
    if (endpoint === FIREBLOCKS_TRANSFER) {
      if (credential.provider !== "fireblocks" || match.transferAssetId === undefined) {
        throw forbidden("body_not_allowed");
      }
      await assets.requireTransferAsset(
        workspace,
        credential,
        match.transferAssetId,
        options.providerTimeoutMs
      );
    }

    const headers = await forwardHeaders(c.req, endpoint, credential, target, body);
    const ticket = catalogueTicket(assets, credential, target);
    let answer: Response;
    try {
      answer = await fetch(`https://${match.host}${target}`, {
        method: endpoint.method,
        headers,
        body: body === "" ? null : body,
        redirect: "manual",
        signal,
      });
    } catch {
      throw badGateway();
    }

    const answerHeaders = new Headers({ [SAFE_PROXY_FROM_PROVIDER_HEADER]: "1" });
    const contentType = answer.headers.get("content-type");
    if (contentType !== null) answerHeaders.set("content-type", contentType);
    const answerBody =
      ticket === null ? answer.body : await assets.observe(workspace, ticket, answer);
    return new Response(answerBody, { status: answer.status, headers: answerHeaders });
  });

  return app;
}

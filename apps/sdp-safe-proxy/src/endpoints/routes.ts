import {
  SAFE_PROXY_CREDENTIAL_REF_HEADER,
  SAFE_PROXY_FIREBLOCKS_API_KEY_HEADER,
  SAFE_PROXY_FROM_PROVIDER_HEADER,
  type SafeProxyProvider,
} from "@sdp/types/safe-proxy";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { Hono, type MiddlewareHandler } from "hono";
import { CREDENTIAL_REQUEST_DEADLINE_MS, fromStore } from "@/credentials/failures";
import {
  credentialFromPayload,
  fireblocksApiKeySchema,
  generatedKeyCredential,
} from "@/credentials/payload";
import type { CredentialStore } from "@/credentials/store";
import type { AllowedEndpoint } from "@/endpoints/endpoint";
import { FIREBLOCKS_GENERATED_KEY_ENDPOINTS, FIREBLOCKS_SUBMISSIONS } from "@/endpoints/fireblocks";
import { type MatchResult, matchEndpoint } from "@/endpoints/match";
import { badGateway, badRequest, credentialUnusable, forbidden, notFound } from "@/errors";
import type { RequestLogEntry } from "@/logger";
import { type AppEnv, bodyWithinLimit } from "@/middleware";
import { authHeaders, type ProviderCredential, type ProviderCredentials } from "@/provider-auth";
import { inReleaseChannel, providerTarget } from "@/utils";
import {
  approvalBody,
  assertApprovalIntent,
  assertRejectableIntent,
  assertWalletOwner,
  readApprovalJson,
} from "./approval";
import { fireblocksSubmissionAllowed } from "./fireblocks-policy";
import { approvalEndpoints, createRpcIntent, createWallet, signMessage } from "./privy";
import { privyDirectSigningAllowed } from "./privy-policy";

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

export function forwardRoutes(options: {
  caller: MiddlewareHandler<AppEnv>;
  credentials: ProviderCredentials;
  credentialStore: CredentialStore;
  providerTimeoutMs: number;
}): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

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
    if (source.mode === "byok") {
      const version = options.credentialStore.versionOf(source.ref);
      if (version !== null) {
        requestLogEntry.credential_id = version.credentialId;
        requestLogEntry.credential_version = version.version;
      }
    }
    if (!inReleaseChannel(match.provider, source.mode)) {
      throw forbidden("provider_not_in_release_channel");
    }
    if (!endpoint.callers.includes(caller)) throw forbidden("caller_not_allowed");
    let credential: ProviderCredential;
    switch (source.mode) {
      case "managed":
        credential = platformCredential(match.provider, options.credentials);
        break;
      case "byok":
        credential = await byokCredential(
          source,
          match.provider,
          match.cluster,
          options.credentialStore,
          requestLogEntry
        );
        break;
      default: {
        const unreachable: never = source;
        return unreachable;
      }
    }

    const headers = new Headers();
    for (const name of endpoint.requestHeaders) {
      const value = c.req.header(name);
      if (value !== undefined) headers.set(name, value);
    }
    if (body !== "") headers.set("content-type", "application/json");
    const auth = await authHeaders(credential, target, body);
    for (const [name, value] of Object.entries(auth)) headers.set(name, value);

    const signal = AbortSignal.timeout(options.providerTimeoutMs);
    if (source.mode === "byok" && FIREBLOCKS_SUBMISSIONS.includes(endpoint)) {
      const allowed = await fireblocksSubmissionAllowed(credential, match.host, body, signal).catch(
        () => false
      );
      if (!allowed) throw forbidden("signing_policy_unverified");
    }
    return forward(match, source, target, headers, body, signal);
  });

  return app;
}

async function forward(
  match: Extract<MatchResult, { allowed: true }>,
  source: CredentialSource,
  target: string,
  headers: Headers,
  body: string,
  signal: AbortSignal
) {
  const { endpoint } = match;
  let outgoing = body;
  if (source.mode === "byok" && endpoint === signMessage)
    throw forbidden("signing_policy_unverified");
  if (source.mode === "byok" && match.operation === "direct_sign") {
    // Bind the decision to this credential and wallet. No mode or cached verdict
    // from the API can bypass the provider reads. A failed read precedes dispatch.
    const allowed = await privyDirectSigningAllowed(
      match.host,
      match.resource.wallet,
      headers,
      signal
    ).catch(() => false);
    if (!allowed) throw forbidden("signing_policy_unverified");
  }
  if (approvalEndpoints.includes(endpoint) && source.mode !== "byok")
    throw forbidden("caller_not_allowed");
  if (endpoint === createWallet && source.mode === "byok")
    await assertWalletOwner(body, match.host, headers, signal);
  if (match.operation === "create_intent") {
    outgoing = await approvalBody({
      kind: endpoint === createRpcIntent ? "RPC" : "TRANSFER",
      wallet: match.resource.wallet,
      cluster: match.cluster,
      host: match.host,
      headers,
      body,
      signal,
    });
  }
  if (match.operation === "reject_intent") {
    await assertRejectableIntent(
      match.host,
      match.resource.transaction,
      headers,
      signal,
      match.cluster
    );
  }
  let answer: Response;
  try {
    answer = await fetch(`https://${match.host}${target}`, {
      method: endpoint.method,
      headers,
      body: outgoing === "" ? null : outgoing,
      redirect: "manual",
      signal,
    });
  } catch {
    throw badGateway();
  }

  if (match.operation === "read_intent" && answer.ok) {
    const data = await readApprovalJson(answer);
    assertApprovalIntent(data, match.resource.transaction, match.cluster);
    return Response.json(data, { headers: { [SAFE_PROXY_FROM_PROVIDER_HEADER]: "1" } });
  }
  const answerHeaders = new Headers({ [SAFE_PROXY_FROM_PROVIDER_HEADER]: "1" });
  const contentType = answer.headers.get("content-type");
  if (contentType !== null) answerHeaders.set("content-type", contentType);
  return new Response(answer.body, { status: answer.status, headers: answerHeaders });
}

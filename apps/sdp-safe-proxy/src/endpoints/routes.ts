import {
  SAFE_PROXY_CREDENTIAL_REF_HEADER,
  SAFE_PROXY_FROM_PROVIDER_HEADER,
  type SafeProxyProvider,
} from "@sdp/types/safe-proxy";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { Hono, type MiddlewareHandler } from "hono";
import { CREDENTIAL_REQUEST_DEADLINE_MS, fromStore } from "@/credentials/failures";
import { credentialFromPayload } from "@/credentials/payload";
import type { CredentialStore } from "@/credentials/store";
import { matchEndpoint } from "@/endpoints/match";
import { badGateway, credentialUnusable, forbidden, notFound } from "@/errors";
import type { RequestLogEntry } from "@/logger";
import { type AppEnv, bodyWithinLimit } from "@/middleware";
import { authHeaders, type ProviderCredential, type ProviderCredentials } from "@/provider-auth";
import { inReleaseChannel, providerTarget } from "@/utils";

type CredentialSource = { mode: "managed" } | { mode: "byok"; ref: string };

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

    const credentialRef = c.req.header(SAFE_PROXY_CREDENTIAL_REF_HEADER);
    const source: CredentialSource =
      credentialRef === undefined ? { mode: "managed" } : { mode: "byok", ref: credentialRef };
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
        credential = await customerCredential(
          match.provider,
          match.cluster,
          options.credentialStore,
          source.ref,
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

    let answer: Response;
    try {
      answer = await fetch(`https://${match.host}${target}`, {
        method: endpoint.method,
        headers,
        body: body === "" ? null : body,
        redirect: "manual",
        signal: AbortSignal.timeout(options.providerTimeoutMs),
      });
    } catch {
      throw badGateway();
    }

    const answerHeaders = new Headers({ [SAFE_PROXY_FROM_PROVIDER_HEADER]: "1" });
    const contentType = answer.headers.get("content-type");
    if (contentType !== null) answerHeaders.set("content-type", contentType);
    return new Response(answer.body, { status: answer.status, headers: answerHeaders });
  });

  return app;
}

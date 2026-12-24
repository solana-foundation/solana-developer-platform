import {
  SAFE_PROXY_CREDENTIAL_REF_HEADER,
  SAFE_PROXY_FROM_PROVIDER_HEADER,
  SAFE_PROXY_PROVIDERS,
  type SafeProxyProvider,
} from "@sdp/types/safe-proxy";
import { solanaClusterSchema } from "@sdp/types/solana-cluster-schema";
import { LEGACY_MAINNET_CLUSTER, type SolanaCluster } from "@sdp/types/well-known-tokens";
import { z } from "zod";
import type { JsonValue } from "@/lib/idempotency";

/** The port the test env names for the local Safe Proxy; nothing listens on it. */
export const TEST_SAFE_PROXY_PORT = "47901";

const TEST_SAFE_PROXY_ORIGIN = `http://127.0.0.1:${TEST_SAFE_PROXY_PORT}`;

/** Where the API sends `provider`'s requests on `cluster`, before the provider's own path. */
export function safeProxyBase(provider: SafeProxyProvider, cluster: SolanaCluster): string {
  // The API still names mainnet `mainnet-beta` to Safe Proxy (see `createSafeProxySender`).
  return `${TEST_SAFE_PROXY_ORIGIN}/${provider}/${cluster === "mainnet" ? LEGACY_MAINNET_CLUSTER : cluster}`;
}

const proxiedPathSchema = z.tuple([
  z.literal(""),
  z.enum(SAFE_PROXY_PROVIDERS),
  solanaClusterSchema,
]);

/** One request the API sent through Safe Proxy, as Safe Proxy reads it. */
export interface SafeProxyRequest {
  provider: SafeProxyProvider;
  cluster: SolanaCluster;
  /** The provider path after Safe Proxy's prefix, query included. */
  path: string;
  /** The secret version the request names, or null for the deployment's own credential. */
  credentialRef: string | null;
}

/**
 * Reads a request bound for Safe Proxy; null for one that went anywhere else (a provider reached
 * directly, a secret store, an RPC endpoint).
 */
export function safeProxyRequest(request: Request): SafeProxyRequest | null {
  const url = new URL(request.url);
  if (url.origin !== TEST_SAFE_PROXY_ORIGIN) return null;
  const segments = url.pathname.split("/");
  const [, provider, cluster] = proxiedPathSchema.parse(segments.slice(0, 3));
  return {
    provider,
    cluster,
    path: `/${segments.slice(3).join("/")}${url.search}`,
    credentialRef: request.headers.get(SAFE_PROXY_CREDENTIAL_REF_HEADER),
  };
}

/** The provider's own answer, as Safe Proxy passes it on. */
export function fromProvider(body: JsonValue, init?: ResponseInit): Response {
  const headers = new Headers(init?.headers);
  headers.set(SAFE_PROXY_FROM_PROVIDER_HEADER, "1");
  return Response.json(body, { ...init, headers });
}

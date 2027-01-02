import { createHttpSender, readJsonBody } from "@sdp/custody/http-sender";
import { UnattributedCallError } from "@sdp/custody/outcome";
import type { Sender } from "@sdp/custody/provider";
import { PROVIDER_WIRE } from "@sdp/custody/provider-wire";
import { createIdentityTokenProvider } from "@sdp/metadata-server/caller";
import { currentClusterScope } from "@sdp/rpc/scope";
import {
  SAFE_PROXY_CREDENTIAL_REF_HEADER,
  SAFE_PROXY_ERROR_CODES,
  SAFE_PROXY_FIREBLOCKS_API_KEY_HEADER,
  SAFE_PROXY_FROM_PROVIDER_HEADER,
  SAFE_PROXY_LOCAL_CALLER_HEADER,
  SAFE_PROXY_ORGANIZATION_HEADER,
  SAFE_PROXY_ORGANIZATION_PATTERN,
  type SafeProxyCaller,
  type SafeProxyErrorCode,
  type SafeProxyProvider,
} from "@sdp/types/safe-proxy";
import { LEGACY_MAINNET_CLUSTER, type SolanaCluster } from "@sdp/types/well-known-tokens";
import { z } from "zod";
import { isCronDisabled } from "@/cron/cron-process";
import { currentDatabaseIdentity } from "@/db/identity";
import { internalError } from "@/lib/errors";
import type { Env } from "@/types/env";

/**
 * Which credential Safe Proxy authenticates a request with: the deployment's own for the provider,
 * or a customer's, named by its exact secret version. Never the credential itself.
 */
export type CustodyCredential = { mode: "managed" } | { mode: "byok"; ref: string };

export interface FireblocksGeneratedKeyCredential {
  mode: "byok_generated_key";
  ref: string;
  fireblocksApiKey: string;
}

export type SafeProxyTarget =
  | { provider: SafeProxyProvider; credential: CustodyCredential; organizationId?: string }
  | {
      provider: "fireblocks";
      credential: FireblocksGeneratedKeyCredential;
      organizationId?: string;
    };

type SafeProxyEnv = Pick<
  Env,
  | "K_SERVICE"
  | "DISABLE_CRON"
  | "SAFE_PROXY_URL"
  | "SAFE_PROXY_CLOUD_RUN_AUDIENCE"
  | "SDP_SAFE_PROXY_PORT"
>;

interface SafeProxyRoute {
  origin: string;
  callerHeaders: () => Promise<Record<string, string>>;
}

/** Bounds the read of a refusal's body: Safe Proxy's own is a few bytes of JSON. */
export const SAFE_PROXY_ANSWER_MAX_BYTES = 64 * 1024;

const localPortSchema = z.coerce.number().int().min(1).max(65_535);

/** These statuses prove the requested operation was never forwarded. */
const REFUSED_BEFORE_PROVIDER: ReadonlySet<number> = new Set([401, 403, 404, 413]);

/**
 * Where Safe Proxy is and how this process proves who it is to it, decided the way Safe Proxy
 * decides its own mode: on Cloud Run an identity token for its audience, anywhere else the local
 * Safe Proxy and the caller named by how this process runs.
 *
 * @throws When a setting the runtime needs is missing or invalid.
 */
export function safeProxyRoute(env: SafeProxyEnv, ownerId?: string): SafeProxyRoute {
  // Bind telemetry to this sender, including jobs that work across tenants. Never copy an
  // incoming HTTP header.
  const identity = currentDatabaseIdentity();
  const organizationId = identity?.kind === "tenant" ? identity.organizationId : ownerId;
  const attribution: Record<string, string> = {};
  if (organizationId && SAFE_PROXY_ORGANIZATION_PATTERN.test(organizationId)) {
    attribution[SAFE_PROXY_ORGANIZATION_HEADER] = organizationId;
  }
  if (env.K_SERVICE === undefined) {
    const port = localPortSchema.safeParse(env.SDP_SAFE_PROXY_PORT);
    if (!port.success) {
      throw new Error(
        "SDP_SAFE_PROXY_PORT is required off Cloud Run (a TCP port); `pnpm dev` and `pnpm dev:api` start Safe Proxy and set it"
      );
    }
    const caller: SafeProxyCaller = isCronDisabled(env) ? "api" : "cron";
    return {
      origin: `http://127.0.0.1:${port.data}`,
      callerHeaders: async () => ({ ...attribution, [SAFE_PROXY_LOCAL_CALLER_HEADER]: caller }),
    };
  }
  const url = env.SAFE_PROXY_URL?.trim();
  const audience = env.SAFE_PROXY_CLOUD_RUN_AUDIENCE?.trim();
  if (!url) throw new Error("SAFE_PROXY_URL is required on Cloud Run");
  if (!audience) throw new Error("SAFE_PROXY_CLOUD_RUN_AUDIENCE is required on Cloud Run");
  const identityToken = createIdentityTokenProvider({
    url,
    audience,
    urlSetting: "SAFE_PROXY_URL",
    audienceSetting: "SAFE_PROXY_CLOUD_RUN_AUDIENCE",
  });
  return {
    origin: new URL(url).origin,
    callerHeaders: async () => ({
      ...attribution,
      Authorization: `Bearer ${await identityToken()}`,
    }),
  };
}

type EgressEnv = Pick<Env, "SAFE_PROXY_EGRESS_ADDRESSES">;
const ipv4 = z.ipv4();

/** The deployment's outbound addresses, in the order customers should see them. */
export function safeProxyEgressAddresses(env: EgressEnv): string[] {
  const addresses = env.SAFE_PROXY_EGRESS_ADDRESSES?.split(",").map((entry) => entry.trim());
  if (
    !addresses ||
    addresses.some((address) => !ipv4.safeParse(address).success) ||
    new Set(addresses).size !== addresses.length
  ) {
    throw internalError(
      "SAFE_PROXY_EGRESS_ADDRESSES must be a comma-separated list of unique IPv4 addresses"
    );
  }
  return addresses;
}

/** Local development needs the outbound addresses only when opening custody setup. */
export function assertSafeProxyConfigured(env: SafeProxyEnv & EgressEnv): void {
  safeProxyRoute(env);
  if (env.K_SERVICE !== undefined) safeProxyEgressAddresses(env);
}

/** The credential a request names; a managed request names none. */
interface CredentialHeaders {
  readonly [SAFE_PROXY_CREDENTIAL_REF_HEADER]?: string;
  readonly [SAFE_PROXY_FIREBLOCKS_API_KEY_HEADER]?: string;
}

function credentialHeaders(
  credential: CustodyCredential | FireblocksGeneratedKeyCredential
): CredentialHeaders {
  switch (credential.mode) {
    case "managed":
      return {};
    case "byok":
      return { [SAFE_PROXY_CREDENTIAL_REF_HEADER]: credential.ref };
    case "byok_generated_key":
      return {
        [SAFE_PROXY_CREDENTIAL_REF_HEADER]: credential.ref,
        [SAFE_PROXY_FIREBLOCKS_API_KEY_HEADER]: credential.fireblocksApiKey,
      };
    default: {
      const unhandled: never = credential;
      throw new Error(`Unhandled custody credential mode: ${String(unhandled)}`);
    }
  }
}

export const safeProxyErrorSchema = z.object({ error: z.enum(SAFE_PROXY_ERROR_CODES) });

/**
 * A catalogue failure precedes a transfer POST. Other 503s, including responses from
 * infrastructure, give no evidence about whether a mutation reached the provider.
 */
async function proxyAnswer(response: Response): Promise<UnattributedCallError | null> {
  if (response.headers.get(SAFE_PROXY_FROM_PROVIDER_HEADER) === "1") return null;
  const refused = REFUSED_BEFORE_PROVIDER.has(response.status);
  if (!refused && response.status !== 503) {
    return new UnattributedCallError({ kind: "no_answer" }, response.status);
  }
  const proxyCode = await refusalCode(response);
  if (!refused && proxyCode !== "sdp_safe_proxy_asset_catalogue_unavailable") {
    return new UnattributedCallError({ kind: "no_answer" }, response.status);
  }
  return new UnattributedCallError(
    proxyCode === null ? { kind: "refused_by_proxy" } : { kind: "refused_by_proxy", proxyCode },
    response.status
  );
}

/** Safe Proxy's error code, or null for a body that does not name one. */
async function refusalCode(response: Response): Promise<SafeProxyErrorCode | null> {
  const parsed = safeProxyErrorSchema.safeParse(
    await readJsonBody(response, SAFE_PROXY_ANSWER_MAX_BYTES)
  );
  return parsed.success ? parsed.data.error : null;
}

/**
 * Sends one provider's requests through Safe Proxy, under the credential the target names, on the
 * cluster of the scope it is created in.
 */
function safeProxyClusterSegment(cluster: SolanaCluster): string {
  return cluster === "mainnet" ? LEGACY_MAINNET_CLUSTER : cluster;
}

export function createSafeProxySender(env: SafeProxyEnv, target: SafeProxyTarget): Sender {
  const { cluster } = currentClusterScope();
  const route = safeProxyRoute(env, target.organizationId);
  const wire = PROVIDER_WIRE[target.provider];
  const credential = credentialHeaders(target.credential);
  const send = createHttpSender({
    // A Safe Proxy revision from before the rename knows mainnet only as `mainnet-beta`.
    origin: () =>
      `${route.origin}/${target.provider}/${safeProxyClusterSegment(cluster)}${wire.basePath}`,
    headers: async () => ({ ...(await route.callerHeaders()), ...credential }),
    idempotencyKeyHeader: wire.idempotencyKeyHeader,
    refusal: proxyAnswer,
  });
  return async (request, signal) => send(await wire.prepare(request), signal);
}

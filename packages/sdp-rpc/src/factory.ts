import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { ManagedRpcProvider } from "@sdp/types/rpc";
import {
  GENESIS_HASH_BY_CLUSTER,
  SOLANA_CLUSTERS,
  type SolanaCluster,
} from "@sdp/types/well-known-tokens";
import {
  type Commitment,
  commitmentComparator,
  createDefaultRpcTransport,
  createSolanaRpcFromTransport,
  getAbortablePromise,
  getSolanaErrorFromJsonRpcError,
  isJsonRpcPayload,
  isSolanaError,
  type RpcTransport,
  type Signature,
  type Slot,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
} from "@solana/kit";
import {
  MinContextSlotNotReachedError,
  RpcTimeoutError,
  RpcUnavailableError,
  SdpRpcError,
} from "./errors";
import {
  MANAGED_RPC_ENV_KEYS,
  MANAGED_RPC_HOSTS,
  managedRpcSlotUrl,
  PUBLIC_CLUSTER_HOSTS,
} from "./managed-rpc-env-keys";
import { withRpcReadContext } from "./read-context";
import { currentClusterScope } from "./scope";
import { confirmedHistoryEvidence, parsedReceiptEvidence } from "./settlement-evidence";
import { withReadSocketRetry } from "./socket-retry";
import {
  DEFAULT_RPC_REQUEST_TIMEOUT_MS,
  getSignatureStatuses,
  type SignatureStatusInfo,
  type SolanaRpc,
} from "./solana";
import { emitRpcTelemetry, markRpcAttemptDeadline, withAttemptTelemetry } from "./telemetry";
import { isTransientJsonRpcError, isTransientRpcError } from "./transient";

/** How long a genesis match is trusted before re-probing: the node behind a URL can be repointed. */
const GENESIS_PROOF_TTL_MS = 30_000;

/** The probe's own deadline; it never runs under a caller's signal, since its result is shared. */
const GENESIS_PROBE_TIMEOUT_MS = 10_000;

/**
 * Where one endpoint stands on serving its configured cluster. No entry, or an expired one, means
 * unproven. A probe in flight is shared by every request that needs it; a mismatch is remembered
 * for `ENDPOINT_COOLDOWN_MS` so an endpoint serving another cluster is not probed on every request.
 */
type GenesisProof =
  | { state: "probing"; probe: Promise<void> }
  | { state: "proven"; expiresAt: number }
  | { state: "mismatched"; error: RpcUnavailableError; expiresAt: number };

/** `<cluster> <endpointUrl>` to its genesis proof. Only `proveGenesis` writes it. */
const genesisProofs = new Map<string, GenesisProof>();

/** The endpoint's live genesis proof, or `null` when it is unproven or its last result expired. */
function liveGenesisProof(genesisProofKey: string): GenesisProof | null {
  const proof = genesisProofs.get(genesisProofKey);
  if (proof === undefined) return null;
  if (proof.state !== "probing" && proof.expiresAt <= Date.now()) return null;
  return proof;
}

/**
 * `<cluster> <endpointUrl>` to the provider's last 401/403 and when it expires, so a refused key is
 * called once per `ENDPOINT_COOLDOWN_MS`, not on every request, even when no other endpoint serves.
 */
const keyRefusals = new Map<string, { error: unknown; expiresAt: number }>();

/**
 * How long an endpoint that failed or reported itself unhealthy stays at the back of its pool's order, so
 * requests return to the preferred provider once it recovers.
 */
const ENDPOINT_COOLDOWN_MS = 30_000;

/**
 * The deadline for one request's whole walk across its pool, genesis probes included: one full
 * attempt deadline (`DEFAULT_RPC_REQUEST_TIMEOUT_MS`, 30 s) plus 15 s to fail over once, so a request never waits an attempt deadline per
 * endpoint.
 */
export const POOL_WALK_TIMEOUT_MS = 45_000;

/** One family of pooled clients: they share failover and cooldown state only with each other. */
interface PoolMemo {
  /** Pool key (cluster plus its endpoint URLs in order) to the memoized pool transport. */
  readonly transports: Map<string, RpcTransport>;
  /** Pool key to the memoized client over that transport. */
  readonly rpcs: Map<string, SolanaRpc>;
}

/** The managed pools behind `createClusterRpc()` and the history client. */
const managedPools: PoolMemo = { transports: new Map(), rpcs: new Map() };

/**
 * `<timeoutMs> <poolKey>` to the memoized bounded client. Each wraps the managed pool's own
 * transport, so a deadline never forks the pool's failover or cooldown state.
 */
const boundedRpcs = new Map<string, SolanaRpc>();

/** Each cluster's Kora upstream: the Solana RPC that cluster's Kora simulates against. */
export const KORA_UPSTREAM_RPC_ENV_KEYS = {
  devnet: "KORA_DEVNET_RPC_URL",
  "mainnet-beta": "KORA_MAINNET_RPC_URL",
} as const satisfies Record<SolanaCluster, string>;

/**
 * Kora upstream clients, keyed by cluster plus URL. Kept apart from `managedPools` so a Kora URL
 * that is also a pool endpoint never shares the pool's client or cooldown state.
 */
const koraUpstreamPools: PoolMemo = { transports: new Map(), rpcs: new Map() };

/**
 * Bound every request through `transport` by `timeoutMs`, combined with the caller's own signal
 * when it has one, so a caller signal never removes the deadline. Whichever fires first aborts.
 *
 * @param transport - The transport to bound.
 * @param timeoutMs - The deadline duration.
 * @param owner - Whether this bounds a provider attempt or the caller's whole request.
 * @returns A transport whose deadline expiry rejects with a transient-classified timeout.
 */
function withTransportDeadline(
  transport: RpcTransport,
  timeoutMs: number,
  owner: "attempt" | "caller"
): RpcTransport {
  return async <TResponse>(rpcRequest: Parameters<RpcTransport>[0]) => {
    const deadline = new AbortController();
    const deadlineSignal =
      owner === "attempt" ? markRpcAttemptDeadline(deadline.signal) : deadline.signal;
    const deadlineReason = new Error("RPC attempt deadline elapsed");
    const timer = setTimeout(() => deadline.abort(deadlineReason), timeoutMs);
    const signal = rpcRequest.signal
      ? AbortSignal.any([rpcRequest.signal, deadlineSignal])
      : deadlineSignal;
    try {
      return await transport<TResponse>({ ...rpcRequest, signal });
    } catch (cause) {
      if (signal.aborted && signal.reason === deadlineReason) {
        throw new RpcTimeoutError(timeoutMs);
      }
      throw cause;
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * Prove `endpointTransport` serves `cluster`, sharing one in-flight probe per endpoint.
 *
 * @param endpointTransport - The endpoint's transport below the caller deadline.
 * @param cluster - The cluster the endpoint is configured for.
 * @param genesisProofKey - The endpoint's proof cache key.
 * @returns Resolves once the endpoint's genesis hash matches `cluster`.
 * @throws RpcUnavailableError `cluster_mismatch` when the endpoint serves another cluster.
 */
function proveGenesis(
  endpointTransport: RpcTransport,
  cluster: SolanaCluster,
  genesisProofKey: string
): Promise<void> {
  const proof = liveGenesisProof(genesisProofKey);
  if (proof !== null) {
    switch (proof.state) {
      case "proven":
        return Promise.resolve();
      case "probing":
        return proof.probe;
      case "mismatched":
        return Promise.reject(proof.error);
      default: {
        const unreachable: never = proof;
        return unreachable;
      }
    }
  }
  // The settle handlers run after the `probing` entry below is written, so they always replace it.
  const probe = (async () =>
    createSolanaRpcFromTransport(
      withTransportDeadline(endpointTransport, GENESIS_PROBE_TIMEOUT_MS, "attempt")
    )
      .getGenesisHash()
      .send())().then(
    (servedGenesisHash) => {
      if (servedGenesisHash !== GENESIS_HASH_BY_CLUSTER[cluster]) {
        const error = new RpcUnavailableError(
          "cluster_mismatch",
          `An RPC endpoint configured for ${cluster} serves a different cluster`,
          { cluster, genesisHash: servedGenesisHash }
        );
        genesisProofs.set(genesisProofKey, {
          state: "mismatched",
          error,
          expiresAt: Date.now() + ENDPOINT_COOLDOWN_MS,
        });
        throw error;
      }
      genesisProofs.set(genesisProofKey, {
        state: "proven",
        expiresAt: Date.now() + GENESIS_PROOF_TTL_MS,
      });
    },
    (cause: unknown) => {
      genesisProofs.delete(genesisProofKey);
      throw cause;
    }
  );
  genesisProofs.set(genesisProofKey, { state: "probing", probe });
  return probe;
}

/**
 * Wrap one endpoint's transport so it proves the endpoint serves `cluster` before the first
 * request and again once the previous proof is older than `GENESIS_PROOF_TTL_MS`.
 * A failed probe or a mismatch means the request was never sent, so the pool may hop to the next
 * endpoint, even for `sendTransaction`; a mismatch is remembered for `ENDPOINT_COOLDOWN_MS` and
 * stays non-transient, so retries stop on it once no endpoint is left. A caller whose signal
 * aborts while the probe runs stops waiting; the probe continues for other callers.
 *
 * @param endpointTransport - The raw transport for `endpointUrl`.
 * @param cluster - The cluster the endpoint is configured for.
 * @param endpointUrl - The endpoint URL, used only as the proof cache key.
 * @returns A transport that probes `getGenesisHash` whenever no unexpired match is recorded.
 */
function withGenesisGuard(
  endpointTransport: RpcTransport,
  cluster: SolanaCluster,
  endpointUrl: string
): RpcTransport {
  const genesisProofKey = `${cluster} ${endpointUrl}`;
  return async <TResponse>(rpcRequest: Parameters<RpcTransport>[0]) => {
    // A proven endpoint sends at once, with no await before the request.
    const proof = liveGenesisProof(genesisProofKey);
    if (proof === null || proof.state !== "proven") {
      try {
        await getAbortablePromise(
          proveGenesis(endpointTransport, cluster, genesisProofKey),
          rpcRequest.signal
        );
      } catch (cause) {
        if (rpcRequest.signal?.aborted) throw cause;
        if (isTransientRpcError(cause) || isClusterMismatch(cause))
          throw new UnsentRequestError(cause);
        throw cause;
      }
    }
    return await endpointTransport<TResponse>(rpcRequest);
  };
}

/**
 * Whether a provider's gateway refused SDP's key (HTTP 401 or 403), before any node saw the request.
 *
 * @param error - What the endpoint threw.
 * @returns `true` for kit's HTTP transport error with status 401 or 403.
 */
function isKeyRefusal(error: unknown): boolean {
  return (
    isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR) &&
    (error.context.statusCode === 401 || error.context.statusCode === 403)
  );
}

/**
 * Wrap one endpoint's transport so a key refusal is remembered for `ENDPOINT_COOLDOWN_MS`: until
 * it expires, every request gets the remembered refusal as an unsent request, without a call.
 *
 * @param endpointTransport - The endpoint's guarded transport.
 * @param refusalKey - `<cluster> <endpointUrl>`, shared by every pool holding the endpoint.
 * @returns A transport that skips a provider that refused its key within the cooldown.
 */
function withKeyRefusalMemo(endpointTransport: RpcTransport, refusalKey: string): RpcTransport {
  return async <TResponse>(rpcRequest: Parameters<RpcTransport>[0]) => {
    const refusal = keyRefusals.get(refusalKey);
    if (refusal !== undefined && refusal.expiresAt > Date.now()) {
      throw new UnsentRequestError(refusal.error);
    }
    try {
      return await endpointTransport<TResponse>(rpcRequest);
    } catch (cause) {
      if (isKeyRefusal(cause)) {
        keyRefusals.set(refusalKey, { error: cause, expiresAt: Date.now() + ENDPOINT_COOLDOWN_MS });
      }
      throw cause;
    }
  };
}

/**
 * The error a pool raises when its last endpoint refused SDP's key, so the API answers
 * `503 RPC_UNAVAILABLE` rather than an unclassified provider 401/403.
 *
 * @param cluster - The pool's cluster.
 * @param everyEndpointRefusedKey - Whether every endpoint the request tried refused its key.
 * @param cause - The last refusal.
 * @returns `not_configured` when every key was refused, else `upstream_unavailable`.
 */
function keyRefusalUnavailable(
  cluster: SolanaCluster,
  everyEndpointRefusedKey: boolean,
  cause: unknown
): RpcUnavailableError {
  return everyEndpointRefusedKey
    ? new RpcUnavailableError(
        "not_configured",
        `Every Solana RPC provider for ${cluster} refused SDP's key`,
        { cluster },
        { cause }
      )
    : new RpcUnavailableError(
        "upstream_unavailable",
        "Solana RPC could not be reached",
        { cluster },
        { cause }
      );
}

function isClusterMismatch(error: unknown): boolean {
  return error instanceof RpcUnavailableError && error.reason === "cluster_mismatch";
}

/**
 * A failure that happened before the request left SDP (the genesis probe failed or found another
 * cluster), so the pool may try another endpoint even for `sendTransaction`.
 */
class UnsentRequestError extends Error {
  constructor(public readonly cause: unknown) {
    super("The request was not sent: its endpoint could not be proven", { cause });
  }
}

/** What an endpoint really threw: the wrapped failure for an unsent request, else `error` itself. */
function unwrapUnsent(error: unknown): unknown {
  return error instanceof UnsentRequestError ? error.cause : error;
}

/** One endpoint attempt: what it answered, or what it threw. */
type AttemptOutcome<TResponse> = { ok: true; response: TResponse } | { ok: false; cause: unknown };

/** What the pool does after an attempt. */
interface AttemptVerdict {
  /** Move the endpoint to the back of the order for `ENDPOINT_COOLDOWN_MS`, for every request. */
  cooldown: boolean;
  /** Ask the next endpoint, unless this was the last one. */
  tryNext: boolean;
}

/**
 * Call one endpoint, capturing a throw as an outcome so the pool judges both the same way.
 *
 * @param endpointTransport - The endpoint's guarded transport.
 * @param rpcRequest - The request to send.
 * @returns The endpoint's response, or the error it threw.
 */
async function attemptEndpoint<TResponse>(
  endpointTransport: RpcTransport,
  rpcRequest: Parameters<RpcTransport>[0]
): Promise<AttemptOutcome<TResponse>> {
  try {
    return { ok: true, response: await endpointTransport<TResponse>(rpcRequest) };
  } catch (cause) {
    return { ok: false, cause };
  }
}

/**
 * The JSON-RPC error in a response body. Nodes answer "can't serve this" with HTTP 200, and kit's
 * HTTP transport only throws on non-2xx, so the pool reads it from the body.
 *
 * @param response - The decoded JSON-RPC response.
 * @returns The served error, or `null` when the body carries none.
 */
function servedJsonRpcError(response: unknown) {
  if (typeof response !== "object" || response === null || !("error" in response)) return null;
  return getSolanaErrorFromJsonRpcError(response.error);
}

/**
 * Decide what the pool does after one attempt:
 *
 * | Attempt                                    | Cooldown | Try next |
 * | ------------------------------------------ | -------- | -------- |
 * | Caller aborted                             | no       | no       |
 * | Never sent (`UnsentRequestError`)          | yes      | yes      |
 * | Provider refused the key (HTTP 401/403)    | yes      | yes      |
 * | `requestAirdrop` got HTTP 429              | no       | yes      |
 * | Read threw a transient error               | yes      | yes      |
 * | `sendTransaction` threw a transient error  | yes      | no       |
 * | Threw anything else                        | no       | no       |
 * | Answered "node unhealthy"                  | yes      | reads    |
 * | `sendTransaction` answered anything else   | no       | no       |
 * | `requestAirdrop` answered another error    | no       | yes      |
 * | Read answered another transient code       | no       | yes      |
 * | Read answered anything else                | no       | no       |
 *
 * A send stops once it left SDP: the failure may arrive after the leader got the transaction, and
 * resubmitting is the send primitive's decision. A 401 or 403 is the provider's gateway refusing
 * SDP's key before any node saw the request, so even a send moves on, and the endpoint cools down
 * because the key fails every request until it is replaced. Only "node unhealthy" cools a node down; the other
 * codes in `TRANSIENT_JSON_RPC_ERROR_CODES` (behind the caller's `minContextSlot`, missing history
 * or block status, `-32603` for an upstream timeout) are about this request, not the node, and a
 * cooldown applies to every request on the cluster. An airdrop the node answered with an error did not happen, so the next provider's
 * faucet may try; the refusal is about that faucet (dry, rate-limited), not the node's health.
 * A faucet that rate-limits with HTTP 429 instead of a served error is the same refusal.
 *
 * @param outcome - The attempt's outcome.
 * @param rpcRequest - The request the attempt sent.
 * @returns Whether to cool the endpoint down and whether to try the next one.
 */
function judgeAttempt<TResponse>(
  outcome: AttemptOutcome<TResponse>,
  rpcRequest: Parameters<RpcTransport>[0]
): AttemptVerdict {
  const method = isJsonRpcPayload(rpcRequest.payload) ? rpcRequest.payload.method : null;
  const isSend = method === "sendTransaction";
  if (!outcome.ok) {
    if (rpcRequest.signal?.aborted) return { cooldown: false, tryNext: false };
    if (outcome.cause instanceof UnsentRequestError) return { cooldown: true, tryNext: true };
    if (isKeyRefusal(outcome.cause)) return { cooldown: true, tryNext: true };
    if (
      method === "requestAirdrop" &&
      isSolanaError(outcome.cause, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR) &&
      outcome.cause.context.statusCode === 429
    ) {
      return { cooldown: false, tryNext: true };
    }
    if (!isTransientRpcError(outcome.cause)) return { cooldown: false, tryNext: false };
    return { cooldown: true, tryNext: !isSend };
  }
  const servedError = servedJsonRpcError(outcome.response);
  if (isSolanaError(servedError, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY)) {
    return { cooldown: true, tryNext: !isSend };
  }
  if (isSend) return { cooldown: false, tryNext: false };
  if (method === "requestAirdrop" && servedError !== null)
    return { cooldown: false, tryNext: true };
  return { cooldown: false, tryNext: isTransientJsonRpcError(servedError) };
}

/**
 * A pool's endpoint indexes in failover order, with those that failed within
 * `ENDPOINT_COOLDOWN_MS` of `now` moved to the back in their original order.
 *
 * @param lastFailedAt - Each endpoint's last failure time, by endpoint index.
 * @param now - The current time.
 * @returns The endpoint indexes to attempt, in order.
 */
function endpointAttemptOrder(lastFailedAt: readonly number[], now: number): number[] {
  const endpointIndexes = lastFailedAt.map((_, endpointIndex) => endpointIndex);
  const isCoolingDown = (endpointIndex: number) =>
    now - lastFailedAt[endpointIndex] < ENDPOINT_COOLDOWN_MS;
  return [
    ...endpointIndexes.filter((endpointIndex) => !isCoolingDown(endpointIndex)),
    ...endpointIndexes.filter(isCoolingDown),
  ];
}

/** One endpoint of a pool and the label its telemetry carries: its managed slot, or Kora's upstream. */
type PoolEndpoint = Readonly<{
  provider: ManagedRpcProvider | "kora-upstream";
  endpointUrl: string;
}>;

interface RpcEndpoint {
  transport: RpcTransport;
  provider: PoolEndpoint["provider"];
  cluster: SolanaCluster;
}

/** The pool's own decisions after an attempt; the attempt itself is logged by its transport. */
function emitPoolDecisions(
  endpoint: RpcEndpoint,
  rpcRequest: Parameters<RpcTransport>[0],
  verdict: AttemptVerdict,
  hasNext: boolean
): void {
  const common = {
    surface: "managed_pool",
    provider: endpoint.provider,
    cluster: endpoint.cluster,
    method: isJsonRpcPayload(rpcRequest.payload) ? rpcRequest.payload.method : "batch",
  } as const;
  if (verdict.cooldown) emitRpcTelemetry({ event: "sdp_rpc_cooldown", ...common });
  if (verdict.tryNext && hasNext) emitRpcTelemetry({ event: "sdp_rpc_failover", ...common });
}

/**
 * Per-request failover across a cluster's endpoints: try each endpoint in `endpointAttemptOrder`
 * and let `judgeAttempt` decide whether to cool it down and whether to ask the next one. The last
 * endpoint's answer or error is returned as-is, so kit raises its typed error, except a key refusal:
 * that becomes `not_configured` when every endpoint refused its key, else `upstream_unavailable`.
 *
 * @param endpoints - Guarded transports with provider names, in failover order.
 * @returns The pool transport.
 */

function createPoolTransport(endpoints: readonly RpcEndpoint[]) {
  const lastFailedAt = endpoints.map(() => Number.NEGATIVE_INFINITY);
  return async <TResponse>(rpcRequest: Parameters<RpcTransport>[0]): Promise<TResponse> => {
    const attemptOrder = endpointAttemptOrder(lastFailedAt, Date.now());
    // NOTE: perf. A `minContextSlot` no endpoint has reached yet walks every endpoint before the
    // last one's -32016 is returned, so a caller issuing parallel reads (wallet balances: 3) pays
    // reads × endpoints requests. Accepted for now: the floor comes from a slot SDP already saw
    // confirmed, so the full walk is rare. If it shows up, stop after two -32016 answers.
    let everyEndpointRefusedKey = true;
    for (let attempt = 0; ; attempt += 1) {
      const endpointIndex = attemptOrder[attempt];
      const endpoint = endpoints[endpointIndex];
      const outcome = await attemptEndpoint<TResponse>(endpoint.transport, rpcRequest);
      const verdict = judgeAttempt(outcome, rpcRequest);
      const isLastEndpoint = attempt === attemptOrder.length - 1;
      emitPoolDecisions(endpoint, rpcRequest, verdict, !isLastEndpoint);
      if (verdict.cooldown) lastFailedAt[endpointIndex] = Date.now();
      const cause = outcome.ok ? undefined : unwrapUnsent(outcome.cause);
      everyEndpointRefusedKey &&= isKeyRefusal(cause);
      if (verdict.tryNext && !isLastEndpoint) continue;
      if (outcome.ok) return outcome.response;
      if (isKeyRefusal(cause))
        throw keyRefusalUnavailable(endpoint.cluster, everyEndpointRefusedKey, cause);
      throw cause;
    }
  };
}

/**
 * The configured endpoint URLs for `cluster`, in failover order: its own managed pool or nothing,
 * never another cluster's.
 *
 * @param cluster - The cluster whose pool to read.
 * @returns Every filled `SOLANA_RPC_<PROVIDER>_<CLUSTER>_API_KEY_URL` value (`managedRpcSlotUrl`), possibly none.
 * @throws RpcUnavailableError `not_configured` when a value isn't an https URL on its slot's host.
 */
function configuredEndpointUrls(cluster: SolanaCluster): string[] {
  return configuredPoolEndpoints(cluster).map(({ endpointUrl }) => endpointUrl);
}

/**
 * The managed pool's providers with an endpoint configured for `cluster`, in failover order.
 * Provider names only: the endpoint URLs carry provider keys and never leave this package.
 *
 * @param cluster - The cluster whose pool to read.
 * @returns The configured providers, possibly none; `default` included when set.
 * @throws RpcUnavailableError `not_configured` when a value isn't an https URL on its slot's host.
 */
export function configuredManagedRpcProviders(cluster: SolanaCluster): ManagedRpcProvider[] {
  return configuredPoolEndpoints(cluster).map(({ provider }) => provider);
}

function configuredPoolEndpoints(
  cluster: SolanaCluster
): { provider: ManagedRpcProvider; endpointUrl: string }[] {
  const envKeys = MANAGED_RPC_ENV_KEYS[cluster];
  const providers = Object.keys(envKeys).filter((provider): provider is keyof typeof envKeys =>
    Object.hasOwn(envKeys, provider)
  );
  return providers.flatMap((provider) => {
    const envKey = envKeys[provider];
    const endpointUrl = managedRpcSlotUrl(envKey);
    if (!endpointUrl) return [];
    assertManagedEndpointUrl(cluster, provider, envKey, endpointUrl);
    return [{ provider, endpointUrl }];
  });
}

/** `<envKey> <endpointUrl>` pairs that passed `assertManagedEndpointUrl`, so each is parsed once. */
const validatedEndpointUrls = new Set<string>();

/**
 * Whether `host` matches a `MANAGED_RPC_HOSTS` rule: equal, or one label before a `*.` suffix.
 *
 * @param host - The URL's lowercase hostname.
 * @param rule - An exact host or `*.<suffix>`.
 * @returns Whether the host matches.
 */
function hostMatchesRule(host: string, rule: string): boolean {
  if (!rule.startsWith("*.")) return host === rule;
  const suffix = rule.slice(1);
  if (!host.endsWith(suffix)) return false;
  const label = host.slice(0, -suffix.length);
  return label.length > 0 && !label.includes(".");
}

/** Hosts no provider can own (RFC 6761 `.test`, `localhost`), for tests and local validators. */
function isReservedHost(host: string): boolean {
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".test") ||
    host === "127.0.0.1" ||
    host === "[::1]"
  );
}

/**
 * Why `endpointUrl` can't serve `provider`'s slot on `cluster`, or `null` when it can. The reason
 * never quotes the URL, which carries the provider's API key.
 *
 * @param cluster - The slot's cluster.
 * @param provider - The slot's provider.
 * @param endpointUrl - The configured value.
 * @returns The reason, or `null`.
 */
function managedEndpointUrlProblem(
  cluster: SolanaCluster,
  provider: ManagedRpcProvider,
  endpointUrl: string
): string | null {
  let url: URL;
  try {
    url = new URL(endpointUrl);
  } catch {
    return "the value is not a URL";
  }
  const host = url.hostname.toLowerCase();
  const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) {
    return "the URL must use https";
  }
  if (isReservedHost(host)) return null;
  const rule = MANAGED_RPC_HOSTS[cluster][provider];
  if (rule !== null) {
    return hostMatchesRule(host, rule) ? null : `the host is not ${provider}'s ${cluster} host`;
  }
  const servesOtherCluster = SOLANA_CLUSTERS.some(
    (otherCluster) =>
      otherCluster !== cluster &&
      (Object.values(MANAGED_RPC_HOSTS[otherCluster]).some(
        (otherRule) => otherRule !== null && hostMatchesRule(host, otherRule)
      ) ||
        PUBLIC_CLUSTER_HOSTS[otherCluster].some((otherHost) => otherHost === host))
  );
  return servesOtherCluster ? "the host serves another cluster" : null;
}

/**
 * Refuse a managed endpoint URL that isn't https or whose host belongs to another provider or
 * cluster, naming the env key and cluster but never the URL.
 *
 * @param cluster - The slot's cluster.
 * @param provider - The slot's provider.
 * @param envKey - The slot's env key.
 * @param endpointUrl - The configured value.
 * @throws RpcUnavailableError `not_configured` when the URL can't serve the slot.
 */
function assertManagedEndpointUrl(
  cluster: SolanaCluster,
  provider: ManagedRpcProvider,
  envKey: string,
  endpointUrl: string
): void {
  const validatedKey = `${envKey} ${endpointUrl}`;
  if (validatedEndpointUrls.has(validatedKey)) return;
  const problem = managedEndpointUrlProblem(cluster, provider, endpointUrl);
  if (problem !== null) {
    throw new RpcUnavailableError(
      "not_configured",
      `${envKey} is not a ${cluster} endpoint: ${problem}`,
      {
        cluster,
        envKey,
      }
    );
  }
  validatedEndpointUrls.add(validatedKey);
}

/**
 * The configured endpoints for `cluster`, in failover order, each with its slot's provider.
 *
 * @param cluster - The cluster whose pool to read.
 * @returns Every filled `SOLANA_RPC_<PROVIDER>_<CLUSTER>_API_KEY_URL` slot (`managedRpcSlotUrl`).
 * @throws RpcUnavailableError `not_configured` when the cluster has no endpoint configured.
 */
function managedPoolEndpoints(cluster: SolanaCluster): PoolEndpoint[] {
  const endpoints = configuredPoolEndpoints(cluster);
  if (endpoints.length === 0) {
    throw new RpcUnavailableError(
      "not_configured",
      `No RPC endpoint is configured for ${cluster}`,
      {
        cluster,
      }
    );
  }
  return endpoints;
}

/** Behaviour options for a cluster client: never a cluster or URL, which come from the scope. */
export type ClusterRpcOptions = Readonly<{
  /** End-to-end deadline for each request, failover hops and genesis probes included. */
  timeoutMs?: number;
  /** Require matching finalized receipts and block headers from independent nodes. */
  corroborateFinalizedReceipts?: boolean;
}>;

/** Select one receipt source per managed provider and hostname, in pool order. */
function independentReceiptEndpoints(endpoints: readonly PoolEndpoint[]): PoolEndpoint[] {
  const providers = new Set<PoolEndpoint["provider"]>();
  const hosts = new Set<string>();
  return endpoints.filter(({ provider, endpointUrl }) => {
    const host = new URL(endpointUrl).hostname;
    if (providers.has(provider) || hosts.has(host)) return false;
    providers.add(provider);
    hosts.add(host);
    return true;
  });
}

/**
 * Check managed pool configuration before listening. A deployment that serves
 * Earn needs two independent receipt sources on each served cluster.
 *
 * @param clusters - Clusters this deployment serves.
 * @param options - Whether receipts require independent providers.
 * @throws RpcUnavailableError for a missing pool or insufficient receipt sources.
 */
export function assertManagedRpcConfigured(
  clusters: readonly SolanaCluster[] = SOLANA_CLUSTERS,
  options: Pick<ClusterRpcOptions, "corroborateFinalizedReceipts"> = {}
): void {
  for (const cluster of clusters) {
    const endpoints = managedPoolEndpoints(cluster);
    if (options.corroborateFinalizedReceipts && independentReceiptEndpoints(endpoints).length < 2)
      throw new RpcUnavailableError(
        "not_configured",
        `Earn requires two independent RPC providers for ${cluster}. Configure different provider slots and hostnames.`,
        { cluster }
      );
  }
}

/**
 * Settlement compares independent RPC evidence. Parsed receipts and confirmed
 * address history omit fields that can vary with the provider's RPC version.
 */
function settlementTransport(
  cluster: SolanaCluster,
  endpoints: readonly PoolEndpoint[],
  pool: RpcTransport
): RpcTransport {
  const sources = independentReceiptEndpoints(endpoints).map(
    (endpoint) => pooledClusterTransport(cluster, [endpoint], managedPools.transports).poolTransport
  );
  return async <T>(request: Parameters<RpcTransport>[0]): Promise<T> => {
    const payload = request.payload;
    if (!isJsonRpcPayload(payload) || !Array.isArray(payload.params)) return pool<T>(request);
    const commitment = payload.params[1]?.commitment;
    const finalizedReceipt =
      (payload.method === "getTransaction" || payload.method === "getBlock") &&
      (commitment === undefined || commitment === "finalized");
    // A reusable redemption address has no nonce. Its latest confirmed history
    // must also agree so one lagging node cannot hide a replacement creation.
    const currentHistory =
      payload.method === "getSignaturesForAddress" && commitment === "confirmed";
    if (!finalizedReceipt && !currentHistory) return pool<T>(request);
    let projection: typeof confirmedHistoryEvidence | typeof parsedReceiptEvidence | undefined;
    if (currentHistory) projection = confirmedHistoryEvidence;
    if (payload.method === "getTransaction" && payload.params[1]?.encoding === "jsonParsed")
      projection = parsedReceiptEvidence;
    const unavailable = () =>
      new RpcUnavailableError(
        "upstream_unavailable",
        "Two independent RPC providers must agree on Earn chain evidence",
        { cluster }
      );
    if (sources.length < 2) throw unavailable();
    const finished = new AbortController();
    const signal = request.signal
      ? AbortSignal.any([request.signal, finished.signal])
      : finished.signal;
    const answers: unknown[] = [];
    // Two fast replies cost two reads. Start another provider every 150 ms
    // while agreement is outstanding, even if a previous read is hung.
    const read = async (source: RpcTransport, index: number) => {
      if (index >= 2) await delay((index - 1) * 150, undefined, { signal });
      signal.throwIfAborted();
      const response = await source<T>({ ...request, signal });
      if (typeof response === "object" && response !== null && "result" in response) {
        const evidence = projection?.safeParse(response.result);
        if (evidence?.success === false) throw unavailable();
        const answer = evidence === undefined ? response.result : evidence.data;
        if (answers.some((previous) => isDeepStrictEqual(previous, answer))) return response;
        answers.push(answer);
      }
      throw unavailable();
    };
    try {
      return await Promise.any(sources.map(read));
    } catch {
      signal.throwIfAborted();
      throw unavailable();
    } finally {
      finished.abort();
    }
  };
}

/**
 * The Solana RPC client for the open cluster scope, over that cluster's managed provider pool
 * with per-request failover, a per-attempt deadline, and a genesis guard on every endpoint.
 * Memoized per process by cluster and pool, so every caller on a cluster shares one client;
 * nothing below the client may read the cluster scope. A caller that hands the client to a helper
 * which sends without a signal passes `timeoutMs`: that client wraps the same pool transport, so
 * failover, cooldowns and genesis proofs stay shared. Otherwise a tighter deadline is an
 * `abortSignal` on `.send()`.
 *
 * @param options - The client's behaviour; omitted, each attempt keeps the pool's own deadline.
 * @param options.timeoutMs - The end-to-end deadline for each request.
 * @returns The RPC client for the scope's cluster.
 * @throws SdpRpcError `CLUSTER_SCOPE_MISSING` outside a cluster scope.
 * @throws RpcUnavailableError `not_configured` when the cluster has no endpoint configured.
 */
export function createClusterRpc(options?: ClusterRpcOptions): SolanaRpc {
  const { cluster } = currentClusterScope();
  const endpoints = managedPoolEndpoints(cluster);
  if (options === undefined) return pooledClusterRpc(cluster, endpoints, managedPools);
  const { poolKey, poolTransport } = pooledClusterTransport(
    cluster,
    endpoints,
    managedPools.transports
  );
  const clientKey = `${options.timeoutMs ?? "pool"} ${options.corroborateFinalizedReceipts ?? false} ${poolKey}`;
  const memoizedRpc = boundedRpcs.get(clientKey);
  if (memoizedRpc) return memoizedRpc;
  const transport = withRpcReadContext(
    options.corroborateFinalizedReceipts
      ? settlementTransport(cluster, endpoints, poolTransport)
      : poolTransport
  );
  const rpc = createSolanaRpcFromTransport(
    options.timeoutMs === undefined
      ? transport
      : withTransportDeadline(transport, options.timeoutMs, "caller")
  );
  boundedRpcs.set(clientKey, rpc);
  return rpc;
}

/**
 * The scope's cluster client for wallet signature history: the same managed pool with the Helius
 * endpoint tried first, for its deeper `getSignaturesForAddress` history, and the other providers
 * as failover. Without a Helius endpoint it is the plain pool. Biome restricts it to observed
 * transfers, so no other caller reorders the pool.
 *
 * @returns The history RPC client for the scope's cluster.
 * @throws SdpRpcError `CLUSTER_SCOPE_MISSING` outside a cluster scope.
 * @throws RpcUnavailableError `not_configured` when the cluster has no endpoint configured.
 */
export function createClusterHistoryRpc(): SolanaRpc {
  const { cluster } = currentClusterScope();
  const endpoints = managedPoolEndpoints(cluster);
  const helius = endpoints.find((endpoint) => endpoint.provider === "helius");
  return pooledClusterRpc(
    cluster,
    helius === undefined
      ? endpoints
      : [helius, ...endpoints.filter((endpoint) => endpoint.endpointUrl !== helius.endpointUrl)],
    managedPools
  );
}

/** Why one endpoint left a floored history read unanswered. */
export type EndpointHistoryFailure =
  /** The endpoint had not reached the floor: SDP's own `context.slot` check or a served `-32016`. */
  | { reason: "node_behind_floor"; contextSlot: bigint }
  | { reason: "history_unavailable"; errorName: string; errorMessage: string };

/** One signature's history status across every endpoint of the scope's managed pool. */
export type EveryEndpointSignatureStatus =
  /** At least one endpoint has a status for it; other endpoints' failures do not matter. */
  | { kind: "found"; status: SignatureStatusInfo }
  /** Every distinct endpoint URL answered at the floor, and none has a status for it. */
  | {
      kind: "absent";
      /** Number of distinct endpoint URLs whose floored history answered without the signature. */
      answeringEndpointCount: number;
    }
  /** No endpoint has a status for it and at least one could not answer at the floor. */
  | { kind: "unresolved"; failures: EndpointHistoryFailure[] };

/**
 * Signature statuses from transaction history on every endpoint of the scope's managed pool, each
 * read floored at `minContextSlot` against the `commitment` bank. The pool takes the first
 * endpoint's answer, and one endpoint's history can miss a landed transaction (a snapshot-booted
 * node, a history-backend error Agave serves as null), so only a null from every endpoint is
 * `absent`. Duplicate URLs in different configured slots count and read only once. Each endpoint
 * is its own one-endpoint pool, sharing the managed pool's genesis proofs and key-refusal memo
 * but never its failover order.
 *
 * @param signatures - The signatures to look up, at most `getSignatureStatuses`' batch limit.
 * @param floor - The slot every endpoint must have reached, and the bank it is checked against.
 * @returns Each signature's status across the pool, in order.
 * @throws SdpRpcError `CLUSTER_SCOPE_MISSING` outside a cluster scope.
 * @throws RpcUnavailableError `not_configured` when the cluster has no endpoint configured.
 */
export async function getSignatureStatusesFromEveryEndpoint(
  signatures: Signature[],
  floor: Readonly<{ minContextSlot: Slot; commitment: Commitment }>
): Promise<EveryEndpointSignatureStatus[]> {
  const { cluster } = currentClusterScope();
  const endpoints = new Map<string, PoolEndpoint>();
  for (const endpoint of managedPoolEndpoints(cluster)) {
    const target = new URL(endpoint.endpointUrl);
    target.hash = "";
    if (!endpoints.has(target.href)) endpoints.set(target.href, endpoint);
  }
  const endpointReads = await Promise.allSettled(
    [...endpoints.values()].map((endpoint) =>
      getSignatureStatuses(pooledClusterRpc(cluster, [endpoint], managedPools), signatures, {
        searchTransactionHistory: true,
        minContextSlot: floor.minContextSlot,
        commitment: floor.commitment,
      })
    )
  );
  const answers = endpointReads.flatMap((read) =>
    read.status === "fulfilled" ? [read.value] : []
  );
  const failures = endpointReads.flatMap((read) =>
    read.status === "rejected" ? [endpointHistoryFailure(read.reason)] : []
  );
  return signatures.map((_signature, index): EveryEndpointSignatureStatus => {
    const found = mostConfirmedStatus(answers.map((statuses) => statuses[index]));
    if (found !== null) return { kind: "found", status: found };
    return failures.length === 0
      ? { kind: "absent", answeringEndpointCount: endpointReads.length }
      : { kind: "unresolved", failures };
  });
}

function endpointHistoryFailure(cause: unknown): EndpointHistoryFailure {
  if (cause instanceof MinContextSlotNotReachedError) {
    return { reason: "node_behind_floor", contextSlot: cause.contextSlot };
  }
  if (isSolanaError(cause, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED)) {
    return { reason: "node_behind_floor", contextSlot: cause.context.contextSlot };
  }
  return cause instanceof Error
    ? { reason: "history_unavailable", errorName: cause.name, errorMessage: cause.message }
    : {
        reason: "history_unavailable",
        errorName: "NonErrorRejection",
        errorMessage: String(cause),
      };
}

function mostConfirmedStatus(
  statuses: ReadonlyArray<SignatureStatusInfo | null>
): SignatureStatusInfo | null {
  let mostConfirmed: SignatureStatusInfo | null = null;
  for (const status of statuses) {
    if (status === null) continue;
    if (mostConfirmed === null || isMoreConfirmed(status, mostConfirmed)) mostConfirmed = status;
  }
  return mostConfirmed;
}

function isMoreConfirmed(status: SignatureStatusInfo, than: SignatureStatusInfo): boolean {
  if (status.confirmationStatus === null) return false;
  if (than.confirmationStatus === null) return true;
  return commitmentComparator(status.confirmationStatus, than.confirmationStatus) > 0;
}

/**
 * The Solana RPC the open scope's cluster's Kora simulates against, for the Fee Payer's own reads
 * (fee pricing, budget reconciliation), so they never share endpoints or failover state with the
 * managed pool. One endpoint, no failover, with the pool's attempt deadline, dead-socket re-send
 * and genesis guard. Memoized per process by cluster and URL. Biome restricts it to
 * `@sdp/fee-payment`.
 *
 * @returns The Kora upstream RPC client for the scope's cluster.
 * @throws SdpRpcError `CLUSTER_SCOPE_MISSING` outside a cluster scope.
 * @throws RpcUnavailableError `not_configured` when the cluster's `KORA_<CLUSTER>_RPC_URL` is unset.
 */
export function createKoraUpstreamRpc(): SolanaRpc {
  const { cluster } = currentClusterScope();
  const envKey = KORA_UPSTREAM_RPC_ENV_KEYS[cluster];
  const endpointUrl = process.env[envKey]?.trim();
  if (!endpointUrl) {
    throw new RpcUnavailableError(
      "not_configured",
      `No Kora upstream RPC is configured for ${cluster}: set ${envKey}`,
      { cluster }
    );
  }
  return pooledClusterRpc(cluster, [{ provider: "kora-upstream", endpointUrl }], koraUpstreamPools);
}

/**
 * Refuse a provider operation that asks for a cluster other than the open scope's. Earn's provider
 * packages still name the cluster their plan targets (HOO-1881), so the URL helpers check it
 * against the scope instead of trusting it.
 *
 * @param cluster - The cluster the provider asked for.
 * @throws SdpRpcError `CLUSTER_SCOPE_MISSING` outside a cluster scope.
 * @throws SdpRpcError `CLUSTER_SCOPE_CONFLICT` when the scope serves the other cluster.
 */
function assertScopeServes(cluster: SolanaCluster): void {
  const openScope = currentClusterScope();
  if (openScope.cluster === cluster) return;
  throw new SdpRpcError(
    "CLUSTER_SCOPE_CONFLICT",
    `Earn work named ${cluster} inside a ${openScope.cluster} cluster scope`,
    { openCluster: openScope.cluster, requestedCluster: cluster }
  );
}

/**
 * The open scope's managed endpoints, in failover order, for an Earn provider that asked for
 * `cluster`; none when the cluster has no pool. Earn's provider packages still build their own
 * transports from a URL and pin one endpoint per operation (ADR 0007 rejects per-request failover
 * inside one plan), so this is the one function that hands a pool URL out of `@sdp/rpc` until
 * those packages take clients (HOO-1881) and the pinning moves to `withConsistentRpcReads`
 * (HOO-2025). Prove each URL with `proveEarnClusterEndpoint` before use.
 *
 * @param cluster - The cluster the provider asked for; it must be the scope's.
 * @returns The configured endpoint URLs, possibly none.
 * @throws SdpRpcError `CLUSTER_SCOPE_MISSING` outside a cluster scope.
 * @throws SdpRpcError `CLUSTER_SCOPE_CONFLICT` when the scope serves the other cluster.
 */
export function earnClusterEndpointUrls(cluster: SolanaCluster): string[] {
  assertScopeServes(cluster);
  return configuredEndpointUrls(cluster);
}

/**
 * Prove `endpointUrl`, one of the open scope's managed endpoints, serves `cluster`, with the probe,
 * proof cache and TTL the pool's genesis guard uses: an endpoint the pool proved is proved here,
 * and the other way round, so the two never probe one endpoint twice.
 *
 * @param cluster - The cluster the provider asked for; it must be the scope's.
 * @param endpointUrl - One of `earnClusterEndpointUrls(cluster)`.
 * @returns Resolves once the endpoint holds an unexpired proof.
 * @throws SdpRpcError `CLUSTER_SCOPE_MISSING` outside a cluster scope.
 * @throws SdpRpcError `CLUSTER_SCOPE_CONFLICT` when the scope serves the other cluster.
 * @throws RpcUnavailableError `not_configured` when `endpointUrl` is not in `cluster`'s pool.
 * @throws RpcUnavailableError `cluster_mismatch` when the endpoint serves another cluster.
 */
export async function proveEarnClusterEndpoint(
  cluster: SolanaCluster,
  endpointUrl: string
): Promise<void> {
  assertScopeServes(cluster);
  if (!configuredEndpointUrls(cluster).includes(endpointUrl)) {
    throw new RpcUnavailableError(
      "not_configured",
      `The endpoint is not in the ${cluster} managed pool`,
      { cluster }
    );
  }
  await proveGenesis(
    withReadSocketRetry(createDefaultRpcTransport({ url: endpointUrl }), endpointUrl),
    cluster,
    `${cluster} ${endpointUrl}`
  );
}

/**
 * One memoized pool transport per cluster and ordered endpoint list, within one family: every
 * endpoint behind the key-refusal memo, per-attempt deadline, read socket retry and genesis guard,
 * with attempt telemetry innermost so each request sent is logged once.
 *
 * @param cluster - The cluster every endpoint must serve.
 * @param poolEndpoints - The endpoints in failover order, each with its telemetry label.
 * @param memoizedTransports - The family's transport memo.
 * @returns The pool key and its transport.
 */
function pooledClusterTransport(
  cluster: SolanaCluster,
  poolEndpoints: readonly PoolEndpoint[],
  memoizedTransports: PoolMemo["transports"]
): { poolKey: string; poolTransport: RpcTransport } {
  const poolKey = `${cluster} ${poolEndpoints
    .map(({ provider, endpointUrl }) => `${provider}=${endpointUrl}`)
    .join(" ")}`;
  const memoizedTransport = memoizedTransports.get(poolKey);
  if (memoizedTransport) return { poolKey, poolTransport: memoizedTransport };
  const endpoints = poolEndpoints.map(({ provider, endpointUrl }): RpcEndpoint => {
    return {
      provider,
      cluster,
      transport: withKeyRefusalMemo(
        withTransportDeadline(
          withGenesisGuard(
            withReadSocketRetry(
              withAttemptTelemetry(createDefaultRpcTransport({ url: endpointUrl }), {
                provider,
                cluster,
              })
            ),
            cluster,
            endpointUrl
          ),
          DEFAULT_RPC_REQUEST_TIMEOUT_MS,
          "attempt"
        ),
        `${cluster} ${endpointUrl}`
      ),
    };
  });
  const poolTransport = withTransportDeadline(
    createPoolTransport(endpoints),
    POOL_WALK_TIMEOUT_MS,
    "attempt"
  );
  memoizedTransports.set(poolKey, poolTransport);
  return { poolKey, poolTransport };
}

/**
 * One memoized pooled client per cluster and ordered endpoint list, within one family. A single
 * endpoint is a pool that never fails over; the pool transport still unwraps a failed genesis
 * probe's error.
 *
 * @param cluster - The cluster every endpoint must serve.
 * @param endpoints - The endpoints in failover order, each with its telemetry label.
 * @param memo - The family the transport and client are kept in.
 * @returns The pooled RPC client.
 */
function pooledClusterRpc(
  cluster: SolanaCluster,
  endpoints: readonly PoolEndpoint[],
  memo: PoolMemo
): SolanaRpc {
  const { poolKey, poolTransport } = pooledClusterTransport(cluster, endpoints, memo.transports);
  const memoizedRpc = memo.rpcs.get(poolKey);
  if (memoizedRpc) return memoizedRpc;
  // The shared confirmation context (`withMinimumRpcSlot`) is a no-op without a
  // scope, so unscoped callers are unchanged; a scoped read injects its
  // `minContextSlot` and observes the returned bank here, at the pool boundary.
  const rpc = createSolanaRpcFromTransport(withRpcReadContext(poolTransport));
  memo.rpcs.set(poolKey, rpc);
  return rpc;
}

/** One managed endpoint's websocket, for `subscriptions.ts` only (its URL carries the key). */
export interface SubscriptionEndpoint {
  provider: ManagedRpcProvider;
  /** The provider's HTTP slot URL, the one the genesis proof keys on. */
  httpUrl: string;
  /** The slot's websocket URL, derived from `httpUrl`. */
  wsUrl: string;
}

/**
 * Providers whose websocket is the slot's own host and path with a `wss:` scheme. Alchemy serves
 * Solana subscriptions from another host, which this package does not derive, so it stays off the
 * subscription order until its URL has a slot of its own.
 */
/** Whether a provider serves PubSub on its HTTP endpoint's host; Alchemy does not. */
const SAME_HOST_WEBSOCKET = {
  triton: true,
  helius: true,
  quicknode: true,
  validationcloud: true,
  nodit: true,
  default: true,
  alchemy: false,
} as const satisfies Record<ManagedRpcProvider, boolean>;

/**
 * The websocket URL behind an HTTP RPC URL: `https:` to `wss:` on the same host and path. A
 * loopback `http:` URL with a port maps to the next port, the local validator's (and surfpool's)
 * convention for its pubsub listener.
 */
function websocketUrlFor(httpUrl: string): string {
  const url = new URL(httpUrl);
  const host = url.hostname.toLowerCase();
  const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  if (url.protocol === "http:") {
    url.protocol = "ws:";
    if (isLoopback && url.port) url.port = String(Number(url.port) + 1);
  } else {
    url.protocol = "wss:";
  }
  return url.toString();
}

/**
 * The open scope's managed endpoints that serve websocket subscriptions, in failover order. Only
 * `subscriptions.ts` reads it; it returns secret-bearing URLs, so nothing outside this package
 * may import it (biome.json fences it).
 *
 * @param cluster - The cluster to subscribe on; it must be the scope's.
 * @returns The endpoints, possibly none.
 * @throws SdpRpcError `CLUSTER_SCOPE_MISSING` outside a cluster scope.
 * @throws SdpRpcError `CLUSTER_SCOPE_CONFLICT` when the scope serves the other cluster.
 */
export function subscriptionEndpoints(cluster: SolanaCluster): SubscriptionEndpoint[] {
  assertScopeServes(cluster);
  return configuredPoolEndpoints(cluster)
    .filter(({ provider }) => SAME_HOST_WEBSOCKET[provider])
    .map(({ provider, endpointUrl }) => ({
      provider,
      httpUrl: endpointUrl,
      wsUrl: websocketUrlFor(endpointUrl),
    }));
}

/**
 * Prove a subscription endpoint's HTTP slot serves `cluster`, sharing the pool's genesis proof
 * cache, before its websocket is trusted: the socket is the same host.
 *
 * @param cluster - The scope's cluster.
 * @param endpoint - One of `subscriptionEndpoints(cluster)`.
 * @throws RpcUnavailableError `cluster_mismatch` when the endpoint serves another cluster.
 */
export async function proveSubscriptionEndpoint(
  cluster: SolanaCluster,
  endpoint: SubscriptionEndpoint
): Promise<void> {
  assertScopeServes(cluster);
  await proveGenesis(
    withReadSocketRetry(createDefaultRpcTransport({ url: endpoint.httpUrl }), endpoint.httpUrl),
    cluster,
    `${cluster} ${endpoint.httpUrl}`
  );
}

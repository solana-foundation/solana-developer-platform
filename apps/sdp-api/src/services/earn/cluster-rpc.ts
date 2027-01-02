import { providerNotConfigured, type SdpEarnError } from "@sdp/earn/errors";
import { RpcUnavailableError } from "@sdp/rpc/errors";
// biome-ignore-start lint/style/noRestrictedImports: Earn's provider packages take endpoint URLs until they take clients (HOO-1881)
import { earnClusterEndpointUrls, isKeyRefusal, proveEarnClusterEndpoint } from "@sdp/rpc/factory";
// biome-ignore-end lint/style/noRestrictedImports: the URL helpers' one importer ends here
import { GENESIS_HASH_BY_CLUSTER, type SolanaCluster } from "@sdp/types/well-known-tokens";
import { getLogger } from "@/runtime/logger";

/**
 * Earn's endpoint URLs for its provider packages. Every other Earn read and send goes through
 * `createClusterRpc()` in the open cluster scope: the project's for a request, the registration's
 * for a cron, the lane's for the catalogue sync.
 * Provider packages still build their own transports from a URL and name the cluster their plan
 * targets (HOO-1881), so these helpers hand them the scope's pool URLs and refuse a provider that
 * asks for the other cluster (`CLUSTER_SCOPE_CONFLICT`). A cluster without a pool fails closed.
 */

/**
 * The managed endpoints a provider operation pins, one per attempt, in failover order. Provider
 * packages build their own transports from these URLs, so each must pass `assertClusterEndpoint`
 * first. Empty when the scope's cluster has no managed pool (raise `earnPoolNotConfigured`); never
 * another cluster's endpoints.
 *
 * @param cluster - The cluster the provider asked for; it must be the scope's.
 * @returns The pool's endpoint URLs, possibly none.
 * @throws SdpRpcError `CLUSTER_SCOPE_MISSING` outside a cluster scope, `CLUSTER_SCOPE_CONFLICT` when
 *   the scope serves the other cluster.
 */
export function earnProviderEndpointUrls(cluster: SolanaCluster): readonly string[] {
  return earnClusterEndpointUrls(cluster);
}

function clusterEnvSuffix(cluster: SolanaCluster): string {
  return cluster === "devnet" ? "DEVNET" : "MAINNET";
}

/** The refusal for a wrong setup. A caller can't fix it, so only the log says what to change. */
function endpointNotConfigured(problem: string, options?: ErrorOptions): SdpEarnError {
  getLogger().error(`earn rpc: ${problem}`);
  return providerNotConfigured("Solana RPC is not available for this environment.", options);
}

/**
 * The refusal for a provider operation on a cluster whose managed pool has no endpoint.
 *
 * @param cluster - The cluster the operation runs on.
 * @returns A `PROVIDER_NOT_CONFIGURED` error; the log names the pool keys to set.
 */
export function earnPoolNotConfigured(cluster: SolanaCluster): SdpEarnError {
  return endpointNotConfigured(
    `No Solana RPC endpoint is configured for ${cluster}. Configure its managed pool ` +
      `(SOLANA_RPC_<PROVIDER>_${clusterEnvSuffix(cluster)}_API_KEY_URL).`
  );
}

/**
 * Refuse to build against an endpoint that has not proved it serves `cluster`.
 *
 * A cluster mismatch does not surface as an error on its own: Kamino's mainnet kvault program id
 * also resolves on devnet with no accounts under it, so the failure mode is "this vault does not
 * exist", or a transaction built for the wrong deployment. Called before every provider build and
 * position read. The proof shares the managed pool's genesis cache, so an endpoint the pool proved
 * in the last 30 s costs no probe here.
 *
 * A failed probe keeps its error as the cause, so the provider failover can tell a transient one
 * and try the next endpoint; a cluster mismatch carries none and stops it.
 *
 * @param cluster - The cluster the endpoint must serve.
 * @param rpcUrl - One of `earnProviderEndpointUrls(cluster)`.
 * @throws SdpEarnError `PROVIDER_NOT_CONFIGURED` when the setup is wrong: the endpoint serves another
 * cluster, is not in the pool, or refuses SDP's key.
 * @throws RpcUnavailableError `upstream_unavailable` when the probe failed any other way, which says
 * nothing about the setup.
 */
export async function assertClusterEndpoint(cluster: SolanaCluster, rpcUrl: string): Promise<void> {
  try {
    await proveEarnClusterEndpoint(cluster, rpcUrl);
  } catch (cause) {
    if (cause instanceof RpcUnavailableError && cause.reason === "cluster_mismatch") {
      throw endpointNotConfigured(
        `The RPC endpoint configured for ${cluster} reports genesis ` +
          `${String(cause.details?.genesisHash)}, not ${GENESIS_HASH_BY_CLUSTER[cluster]}. ` +
          "Building against it would address the wrong chain, so SDP refuses. Point " +
          `SOLANA_RPC_<PROVIDER>_${clusterEnvSuffix(cluster)}_API_KEY_URL at a ${cluster} endpoint.`
      );
    }
    const unverified = `Could not verify that the configured ${cluster} RPC endpoint serves ${cluster}`;
    if (cause instanceof RpcUnavailableError || isKeyRefusal(cause)) {
      throw endpointNotConfigured(
        `${unverified}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause }
      );
    }
    throw new RpcUnavailableError("upstream_unavailable", unverified, { cluster }, { cause });
  }
}

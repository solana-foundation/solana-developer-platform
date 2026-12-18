import {
  LEGACY_MAINNET_CLUSTER,
  parseSolanaCluster,
  type SolanaCluster,
} from "@sdp/types/well-known-tokens";

/**
 * The value an Earn `host_cluster` column stores for each cluster. Rows still hold the legacy
 * `mainnet-beta`, and the CHECK constraints on `earn_vault_compositions` and
 * `earn_strategy_title_overrides` admit only it, so writers and SQL filters store it until a
 * migration rewrites the rows. Readers accept both through {@link readStoredCluster}.
 */
const STORED_CLUSTER = {
  devnet: "devnet",
  mainnet: LEGACY_MAINNET_CLUSTER,
} as const satisfies Record<SolanaCluster, string>;

export type StoredCluster = (typeof STORED_CLUSTER)[SolanaCluster];

export function storedCluster(cluster: SolanaCluster): StoredCluster {
  return STORED_CLUSTER[cluster];
}

/** A stored `host_cluster`, `null` when the column is NULL. Throws on a value no cluster stores. */
export function readStoredCluster(value: unknown): SolanaCluster | null {
  if (value === null || value === undefined) return null;
  const cluster = parseSolanaCluster(value);
  if (cluster === null) throw new Error(`Unknown stored host_cluster: ${String(value)}`);
  return cluster;
}

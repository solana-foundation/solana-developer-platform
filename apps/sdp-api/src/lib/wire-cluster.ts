import { LEGACY_MAINNET_CLUSTER, type SolanaCluster } from "@sdp/types/well-known-tokens";

/** A cluster as the API sends it for this release. */
export type WireSolanaCluster = Exclude<SolanaCluster, "mainnet"> | typeof LEGACY_MAINNET_CLUSTER;

/**
 * The API ships before the dashboard, and a dashboard built before the rename parses only
 * `devnet | mainnet-beta`. So responses keep naming mainnet `mainnet-beta` for one release, until
 * every served dashboard reads both; the follow-up switches this to `mainnet`.
 */
export function wireCluster(cluster: SolanaCluster): WireSolanaCluster {
  return cluster === "mainnet" ? LEGACY_MAINNET_CLUSTER : cluster;
}

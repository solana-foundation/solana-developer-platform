import { z } from "zod";
import { LEGACY_MAINNET_CLUSTER, SOLANA_CLUSTERS, type SolanaCluster } from "./well-known-tokens";

/**
 * A cluster id read at a wire boundary. Accepts the legacy `mainnet-beta` and returns `mainnet`, so
 * a caller, a stored row or a not-yet-redeployed peer that still sends the old id keeps working.
 */
export const solanaClusterSchema: z.ZodType<
  SolanaCluster,
  SolanaCluster | typeof LEGACY_MAINNET_CLUSTER
> = z
  .enum([...SOLANA_CLUSTERS, LEGACY_MAINNET_CLUSTER])
  .transform(
    (cluster): SolanaCluster => (cluster === LEGACY_MAINNET_CLUSTER ? "mainnet" : cluster)
  );

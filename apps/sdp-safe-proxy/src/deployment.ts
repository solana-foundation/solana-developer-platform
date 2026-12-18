import { type CustodyMode, isCustodyModeAllowedInEnvironment } from "@sdp/types/custody";
import type { SafeProxyProvider } from "@sdp/types/safe-proxy";
import { solanaClusterSchema } from "@sdp/types/solana-cluster-schema";
import {
  SDP_ENVIRONMENT_BY_CLUSTER,
  SOLANA_CLUSTERS,
  type SolanaCluster,
} from "@sdp/types/well-known-tokens";
import { z } from "zod";
import { inReleaseChannel, readEnv } from "./utils";

function readAllowedClusters(): readonly SolanaCluster[] {
  if (process.env.K_SERVICE === undefined) return SOLANA_CLUSTERS;
  return readEnv({
    SAFE_PROXY_ALLOWED_CLUSTERS: z
      .string()
      .transform((value) => value.split(","))
      .pipe(z.array(solanaClusterSchema).min(1)),
  }).SAFE_PROXY_ALLOWED_CLUSTERS;
}

// Validate once at startup, before the server can accept requests.
export const deployment = { allowedClusters: readAllowedClusters() } as const;

export function custodyModeAllowedOnCluster(mode: CustodyMode, cluster: SolanaCluster): boolean {
  return isCustodyModeAllowedInEnvironment(SDP_ENVIRONMENT_BY_CLUSTER[cluster], mode);
}

export function servesCustodyMode(provider: SafeProxyProvider, mode: CustodyMode): boolean {
  return (
    inReleaseChannel(provider, mode) &&
    deployment.allowedClusters.some((cluster) => custodyModeAllowedOnCluster(mode, cluster))
  );
}

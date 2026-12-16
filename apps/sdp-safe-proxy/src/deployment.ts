import { SOLANA_CLUSTERS, type SolanaCluster } from "@sdp/types/well-known-tokens";
import { z } from "zod";
import { readEnv } from "./utils";

function readAllowedClusters(): readonly SolanaCluster[] {
  if (process.env.K_SERVICE === undefined) return SOLANA_CLUSTERS;
  return readEnv({
    SAFE_PROXY_ALLOWED_CLUSTERS: z
      .string()
      .transform((value) => value.split(","))
      .pipe(z.array(z.enum(SOLANA_CLUSTERS)).min(1)),
  }).SAFE_PROXY_ALLOWED_CLUSTERS;
}

// Validate once at startup, before the server can accept requests.
export const deployment = { allowedClusters: readAllowedClusters() } as const;

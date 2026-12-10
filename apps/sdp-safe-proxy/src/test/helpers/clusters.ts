import assert from "node:assert/strict";
import type { SafeProxyProvider } from "@sdp/types/safe-proxy";
import { SOLANA_CLUSTERS } from "@sdp/types/well-known-tokens";
import { PROVIDER_DECLARATIONS } from "@/endpoints/match";

const served = SOLANA_CLUSTERS.find((cluster) =>
  Object.values(PROVIDER_DECLARATIONS).every(({ hosts }) => hosts[cluster] !== null)
);
assert.ok(served, "no cluster serves every provider");
export const SERVED_CLUSTER = served;

export function servedHost(provider: SafeProxyProvider): string {
  const host = PROVIDER_DECLARATIONS[provider].hosts[SERVED_CLUSTER];
  assert.ok(host !== null, `${provider} declares no host for ${SERVED_CLUSTER}`);
  return host;
}

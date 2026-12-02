import type { ProviderPolicyCheck } from "@sdp/types/custody";
import { custodyClusterConfig } from "#/cluster-config";
import { denormalizePrivyWalletId } from "#/provider-wallet-ids";
import { privyProvider } from "./definition";
import { createPrivySender, type PrivyCredential } from "./sender";

const PRIVY_POLICY_TIMEOUT_MS = 10_000;

export async function readPrivyWalletPolicy(
  credential: PrivyCredential,
  walletId: string
): Promise<Pick<ProviderPolicyCheck, "status" | "reason">> {
  const id = denormalizePrivyWalletId(walletId);
  // Read outside the catch below: a call made without a cluster is a bug, never a policy verdict.
  custodyClusterConfig();
  const sender = createPrivySender(credential);
  try {
    const signal = AbortSignal.timeout(PRIVY_POLICY_TIMEOUT_MS);
    return await privyProvider.policy.read((request) => sender(request, signal), id);
  } catch {
    return { status: "unknown", reason: "provider_unavailable" };
  }
}

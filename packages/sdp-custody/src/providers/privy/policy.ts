import type { ProviderPolicyCheck } from "@sdp/types/custody";
import { custodyClusterConfig } from "#/cluster-config";
import type { Sender } from "#/provider";
import { denormalizePrivyWalletId } from "#/provider-wallet-ids";
import { privyProvider } from "./definition";

const PRIVY_POLICY_TIMEOUT_MS = 10_000;

export async function readPrivyWalletPolicy(
  sender: Sender,
  walletId: string
): Promise<Pick<ProviderPolicyCheck, "status" | "reason">> {
  const id = denormalizePrivyWalletId(walletId);
  // Read outside the catch below: a call made without a cluster is a bug, never a policy verdict.
  custodyClusterConfig();
  try {
    const signal = AbortSignal.timeout(PRIVY_POLICY_TIMEOUT_MS);
    return await privyProvider.policy.read((request) => sender(request, signal), id);
  } catch {
    return { status: "unknown", reason: "provider_unavailable" };
  }
}

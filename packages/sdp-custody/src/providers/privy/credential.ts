import { custodyClusterConfig } from "#/cluster-config";
import type { CredentialCheck } from "#/provider";
import { privyProvider } from "./definition";
import { createPrivySender, type PrivyCredential } from "./sender";

const PRIVY_CHECK_TIMEOUT_MS = 10_000;

export async function checkPrivyCredential(credential: PrivyCredential): Promise<CredentialCheck> {
  // Read outside the catch below: a call made without a cluster is a bug, never a credential verdict.
  custodyClusterConfig();
  const sender = createPrivySender(credential);
  try {
    const signal = AbortSignal.timeout(PRIVY_CHECK_TIMEOUT_MS);
    return await privyProvider.credential.check((request) => sender(request, signal));
  } catch {
    return "retry_unknown";
  }
}

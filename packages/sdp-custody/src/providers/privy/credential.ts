import { custodyClusterConfig } from "#/cluster-config";
import type { CredentialCheck, Sender } from "#/provider";
import { privyProvider } from "./definition";

const PRIVY_CHECK_TIMEOUT_MS = 10_000;

/** Checks the credential `sender` authenticates with. */
export async function checkPrivyCredential(sender: Sender): Promise<CredentialCheck> {
  // Read outside the catch below: a call made without a cluster is a bug, never a credential verdict.
  custodyClusterConfig();
  try {
    const signal = AbortSignal.timeout(PRIVY_CHECK_TIMEOUT_MS);
    return await privyProvider.credential.check((request) => sender(request, signal));
  } catch {
    return "retry_unknown";
  }
}

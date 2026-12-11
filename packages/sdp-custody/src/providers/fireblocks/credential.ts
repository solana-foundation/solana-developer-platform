import type { Address } from "@solana/kit";
import { custodyClusterConfig } from "#/cluster-config";
import { isUnusableCredentialRefusal, UnattributedCallError } from "#/outcome";
import type { Sender } from "#/provider";
import { fireblocksProvider } from "./definition";

const CREDENTIAL_CHECK_TIMEOUT_MS = 10_000;

/**
 * One address read of a vault account with the credential `sender` authenticates with. Never
 * exposes a signer or proposes a transaction.
 */
export async function checkFireblocksCredential(
  sender: Sender,
  vaultAccountId: string
): Promise<{ status: "success"; address: Address } | { status: "failed" | "retry_unknown" }> {
  // Read outside the catch below: a call made without a cluster is a bug, never a credential verdict.
  custodyClusterConfig();
  try {
    const signal = AbortSignal.timeout(CREDENTIAL_CHECK_TIMEOUT_MS);
    const { address } = await fireblocksProvider.getWallet(
      (request) => sender(request, signal),
      vaultAccountId
    );
    return { status: "success", address };
  } catch (error) {
    // Fireblocks answers 404 for a vault account the API user cannot see.
    const refused =
      error instanceof UnattributedCallError &&
      (isUnusableCredentialRefusal(error) ||
        error.kind === "credential" ||
        (error.kind === "rejected" && error.httpStatus === 404));
    return { status: refused ? "failed" : "retry_unknown" };
  }
}

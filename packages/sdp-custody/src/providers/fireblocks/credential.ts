import type { Address } from "@solana/kit";
import { custodyClusterConfig } from "#/cluster-config";
import { UnattributedCallError } from "#/outcome";
import type { Sender } from "#/provider";
import { fireblocksProvider } from "./definition";
import { createFireblocksSender, type FireblocksCredential } from "./sender";

const CREDENTIAL_CHECK_TIMEOUT_MS = 10_000;

/** One authenticated address read. Never exposes a signer or proposes a transaction. */
export async function checkFireblocksCredential(
  credential: FireblocksCredential & { vaultAccountId: string }
): Promise<{ status: "success"; address: Address } | { status: "failed" | "retry_unknown" }> {
  // Read outside the catch below: a call made without a cluster is a bug, never a credential verdict.
  custodyClusterConfig();
  let sender: Sender;
  try {
    sender = await createFireblocksSender(credential);
  } catch {
    return { status: "failed" };
  }
  try {
    return { status: "success", address: await readAddress(sender, credential.vaultAccountId) };
  } catch (error) {
    // Fireblocks answers 404 for a vault account the API user cannot see.
    const refused =
      error instanceof UnattributedCallError &&
      (error.kind === "credential" || error.httpStatus === 404);
    return { status: refused ? "failed" : "retry_unknown" };
  }
}

/** The vault account's Solana address, read with the API user's credential. Throws when it cannot be read. */
export async function readFireblocksVaultAddress(
  credential: FireblocksCredential,
  vaultAccountId: string
): Promise<Address> {
  return readAddress(await createFireblocksSender(credential), vaultAccountId);
}

async function readAddress(sender: Sender, vaultAccountId: string): Promise<Address> {
  const signal = AbortSignal.timeout(CREDENTIAL_CHECK_TIMEOUT_MS);
  const { address } = await fireblocksProvider.getWallet(
    (request) => sender(request, signal),
    vaultAccountId
  );
  return address;
}

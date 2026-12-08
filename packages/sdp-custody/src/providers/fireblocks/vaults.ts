import { z } from "zod";
import { custodyClusterConfig } from "#/cluster-config";
import type { CustodyVault } from "#/provider";
import type { CustodyProvisioningRuntime } from "#/shared/runtime";
import { SigningError } from "#/signing";
import { fireblocksVault, fireblocksVaultSchema } from "./api";
import { fireblocksProvider } from "./definition";
import { fireblocksRequest } from "./http";
import { createFireblocksSender } from "./sender";

const VAULT_READ_TIMEOUT_MS = 10_000;

export interface FireblocksVaultPage {
  vaults: CustodyVault[];
  nextCursor: string | null;
}
interface VaultAccess {
  apiKey: string;
  apiSecretPem: string;
}

const pageSchema = z.object({
  accounts: z.array(fireblocksVaultSchema).max(50),
  paging: z.object({ after: z.string().max(512).nullish() }).nullish(),
});
function requestConfig(config: VaultAccess) {
  return {
    apiKey: config.apiKey,
    apiSecretPem: config.apiSecretPem,
    method: "GET" as const,
  };
}

/** One bounded provider read. Never follow provider-supplied pagination URLs. */
export async function listFireblocksVaults(
  runtime: CustodyProvisioningRuntime,
  config: VaultAccess,
  options: { after?: string; namePrefix?: string } = {}
): Promise<FireblocksVaultPage> {
  const nativeAsset = custodyClusterConfig().fireblocks.nativeAsset;
  const query = new URLSearchParams({ limit: "50", assetId: nativeAsset });
  if (options.after) query.set("after", options.after);
  if (options.namePrefix) query.set("namePrefix", options.namePrefix);
  const parsed = pageSchema.safeParse(
    await fireblocksRequest<unknown>(runtime, {
      ...requestConfig(config),
      uri: `/v1/vault/accounts_paged?${query}`,
    })
  );
  if (!parsed.success)
    throw new SigningError("Invalid Fireblocks vault page", "PROVIDER_NOT_CONFIGURED");
  const result = parsed.data;
  const after = result.paging?.after;
  return {
    vaults: result.accounts
      .map((item) => fireblocksVault(item, nativeAsset))
      .filter((item) => item.hasSolanaWallet),
    nextCursor:
      typeof after === "string" && after.length > 0 && after !== options.after ? after : null,
  };
}

/** Confirm the selected vault's current name and network before importing it. */
export async function getFireblocksVault(config: VaultAccess, id: string): Promise<CustodyVault> {
  if (!/^\d{1,100}$/.test(id))
    throw new SigningError("Invalid vault ID", "PROVIDER_NOT_CONFIGURED");
  const sender = await createFireblocksSender(config);
  const signal = AbortSignal.timeout(VAULT_READ_TIMEOUT_MS);
  return fireblocksProvider.vaults.read(
    (request) => sender(request, signal),
    id,
    custodyClusterConfig().fireblocks.nativeAsset
  );
}

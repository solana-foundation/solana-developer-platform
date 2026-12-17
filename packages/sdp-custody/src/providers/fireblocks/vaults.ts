import { FIREBLOCKS_LIST_MAX_RESPONSE_BYTES } from "@sdp/types/fireblocks";
import { z } from "zod";
import { custodyClusterConfig } from "#/cluster-config";
import type { CustodyVault, Sender } from "#/provider";
import { SigningError } from "#/signing";
import {
  fireblocksApiError,
  fireblocksVault,
  fireblocksVaultSchema,
  isFireblocksSuccess,
} from "./api";
import { fireblocksProvider } from "./definition";

const VAULT_READ_TIMEOUT_MS = 10_000;

export interface FireblocksVaultPage {
  vaults: CustodyVault[];
  nextCursor: string | null;
}

const pageSchema = z.object({
  accounts: z.array(fireblocksVaultSchema).max(50),
  paging: z.object({ after: z.string().max(512).nullish() }).nullish(),
});

/** One bounded provider read. Never follow provider-supplied pagination URLs. */
export async function listFireblocksVaults(
  sender: Sender,
  options: { after?: string; namePrefix?: string } = {}
): Promise<FireblocksVaultPage> {
  const nativeAsset = custodyClusterConfig().fireblocks.nativeAsset;
  const query = new URLSearchParams({ limit: "50", assetId: nativeAsset });
  if (options.after) query.set("after", options.after);
  if (options.namePrefix) query.set("namePrefix", options.namePrefix);
  const response = await sender(
    {
      method: "GET",
      path: `/v1/vault/accounts_paged?${query}`,
      maxResponseBytes: FIREBLOCKS_LIST_MAX_RESPONSE_BYTES,
    },
    AbortSignal.timeout(VAULT_READ_TIMEOUT_MS)
  );
  if (!isFireblocksSuccess(response)) throw fireblocksApiError(response);
  const parsed = pageSchema.safeParse(response.body);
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
export async function getFireblocksVault(sender: Sender, id: string): Promise<CustodyVault> {
  if (!/^\d{1,100}$/.test(id))
    throw new SigningError("Invalid vault ID", "PROVIDER_NOT_CONFIGURED");
  const signal = AbortSignal.timeout(VAULT_READ_TIMEOUT_MS);
  return fireblocksProvider.vaults.read(
    (request) => sender(request, signal),
    id,
    custodyClusterConfig().fireblocks.nativeAsset
  );
}

import type { Address } from "@solana/kit";
import { custodyClusterConfig } from "#/cluster-config";
import { parseAnswer, type UnattributedCallError, unexpectedAnswer } from "#/outcome";
import type { CreateWalletRequest, ProviderRequest, ProviderResponse, Send } from "#/provider";
import type { CustodyProvisioningRuntime } from "#/shared/runtime";
import { SigningError } from "#/signing";
import {
  FIREBLOCKS_VAULT_ACCOUNTS_PATH,
  fireblocksAddressListSchema,
  fireblocksApiError,
  fireblocksCreatedVaultSchema,
  fireblocksFirstAddressPath,
  fireblocksListedAddressSchema,
  fireblocksVaultAssetPath,
  isFireblocksSuccess,
} from "./api";
import type { FireblocksApiError } from "./http";

/** Fireblocks' limit on a vault account's name. */
const MAX_VAULT_NAME_LENGTH = 64;

/**
 * The addresses a vault lists for one asset: none yet, or the first one listed, null when that
 * entry is not a Solana address.
 */
type VaultAddresses = { listed: false } | { listed: true; first: Address | null };

/**
 * Creates a vault account, adds the cluster's native asset to it and waits for its address. The
 * wallet id is the new vault's id.
 */
export async function createFireblocksVaultWallet(
  send: Send,
  { organizationId, idempotencyKey, displayName }: CreateWalletRequest,
  sleep: CustodyProvisioningRuntime["sleep"]
): Promise<{ walletId: string; address: Address }> {
  const nativeAsset = custodyClusterConfig().fireblocks.nativeAsset;

  const createVault: ProviderRequest = {
    method: "POST",
    path: FIREBLOCKS_VAULT_ACCOUNTS_PATH,
    body: { name: displayName.slice(0, MAX_VAULT_NAME_LENGTH), customerRefId: organizationId },
  };
  if (idempotencyKey !== null) createVault.idempotencyKey = `${idempotencyKey}:vault`;
  const vaultResponse = await send(createVault);
  if (!isFireblocksSuccess(vaultResponse)) throw createAnswerError(vaultResponse);
  // A success SDP cannot read may still have created the vault.
  const vaultId = parseAnswer(fireblocksCreatedVaultSchema, vaultResponse).id;

  const addAsset: ProviderRequest = {
    method: "POST",
    path: fireblocksVaultAssetPath(vaultId, nativeAsset),
    body: {},
  };
  if (idempotencyKey !== null) addAsset.idempotencyKey = `${idempotencyKey}:asset`;
  const assetResponse = await send(addAsset);
  // 409: the vault already holds the asset's wallet.
  if (!isFireblocksSuccess(assetResponse) && assetResponse.status !== 409) {
    throw createAnswerError(assetResponse);
  }

  // The Fireblocks signer expects addresses_paginated to return at least one address.
  const addresses = await readAddressesWithRetry(send, sleep, vaultId, nativeAsset);
  if (!addresses.listed || !addresses.first) {
    throw new SigningError(
      "Fireblocks vault wallet created, but no addresses are available",
      "PROVIDER_NOT_CONFIGURED"
    );
  }

  return { walletId: vaultId, address: addresses.first };
}

/** A 5xx leaves the create's outcome unknown: the vault may exist, so it is not a refusal. */
function createAnswerError(response: ProviderResponse): UnattributedCallError | FireblocksApiError {
  return response.status >= 500 ? unexpectedAnswer(response) : fireblocksApiError(response);
}

async function readAddressesWithRetry(
  send: Send,
  sleep: CustodyProvisioningRuntime["sleep"],
  vaultId: string,
  nativeAsset: string
): Promise<VaultAddresses> {
  const maxAttempts = 5;
  const delayMs = 1000;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const addresses = await readAddresses(send, vaultId, nativeAsset);

    if (addresses.listed) {
      return addresses;
    }

    if (attempt < maxAttempts) {
      await sleep(delayMs);
    }
  }

  return { listed: false };
}

async function readAddresses(
  send: Send,
  vaultId: string,
  nativeAsset: string
): Promise<VaultAddresses> {
  const response = await send({
    method: "GET",
    path: fireblocksFirstAddressPath(vaultId, nativeAsset),
  });
  if (!isFireblocksSuccess(response)) throw createAnswerError(response);
  const list = fireblocksAddressListSchema.safeParse(response.body);
  if (!list.success || list.data.addresses.length === 0) return { listed: false };
  const first = fireblocksListedAddressSchema.safeParse(list.data.addresses[0]);
  return { listed: true, first: first.success ? first.data.address : null };
}

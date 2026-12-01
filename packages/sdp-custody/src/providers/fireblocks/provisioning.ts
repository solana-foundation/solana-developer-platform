import { custodyClusterConfig } from "#/cluster-config";
import type { Send, VaultAddresses } from "#/provider";
import { normalizePem } from "#/shared/common";
import type { CustodyProvisioningRuntime } from "#/shared/runtime";
import { SigningError } from "#/signing";
import { fireblocksProvider } from "./definition";
import { createFireblocksSender } from "./sender";

const FIREBLOCKS_REQUEST_TIMEOUT_MS = 10_000;

export interface ProvisionFireblocksOptions {
  idempotencyKey?: string;
  orgId: string;
  orgSlug: string;
  vaultAccountId?: string;
}

export interface FireblocksProvisioningConfig {
  apiKey?: string;
  apiSecretPem?: string;
}

export interface ProvisionFireblocksResult {
  publicKey: string;
  vaultAccountId: string;
}

export async function provisionFireblocksVaultAccount(
  { sleep }: Pick<CustodyProvisioningRuntime, "sleep">,
  config: FireblocksProvisioningConfig,
  options: ProvisionFireblocksOptions
): Promise<ProvisionFireblocksResult> {
  const apiKey = config.apiKey;
  const apiSecretPem = config.apiSecretPem ? normalizePem(config.apiSecretPem) : undefined;

  if (!apiKey || !apiSecretPem) {
    throw new SigningError(
      "Fireblocks environment variables not configured: FIREBLOCKS_API_KEY, FIREBLOCKS_API_SECRET",
      "PROVIDER_NOT_CONFIGURED"
    );
  }

  const assetId = custodyClusterConfig().fireblocks.nativeAsset;
  const sender = await createFireblocksSender({ apiKey, apiSecretPem });
  // Each request gets its own deadline, as the address polling below makes several.
  const send: Send = (request) =>
    sender(request, AbortSignal.timeout(FIREBLOCKS_REQUEST_TIMEOUT_MS));

  let vaultAccountId = options.vaultAccountId;

  if (!vaultAccountId) {
    const createdId = await fireblocksProvider.vaults.create(send, {
      name: `sdp-${options.orgSlug || options.orgId}`.slice(0, 64),
      customerRefId: options.orgId,
      idempotencyKey: options.idempotencyKey ? `${options.idempotencyKey}:vault` : undefined,
    });

    if (!createdId) {
      throw new SigningError("Fireblocks vault account creation failed", "PROVIDER_NOT_CONFIGURED");
    }

    vaultAccountId = createdId;
  }

  // Ensure the asset wallet exists for this vault account.
  await fireblocksProvider.vaults.addAsset(send, {
    vaultId: vaultAccountId,
    assetId,
    idempotencyKey: options.idempotencyKey ? `${options.idempotencyKey}:asset` : undefined,
  });

  // Ensure the address exists (Fireblocks signer expects addresses_paginated to return at least one).
  const addresses = await readAddressesWithRetry(send, sleep, vaultAccountId, assetId);

  if (!addresses.listed || !addresses.first) {
    throw new SigningError(
      "Fireblocks vault wallet created, but no addresses are available",
      "PROVIDER_NOT_CONFIGURED"
    );
  }

  return { vaultAccountId, publicKey: addresses.first };
}

async function readAddressesWithRetry(
  send: Send,
  sleep: CustodyProvisioningRuntime["sleep"],
  vaultAccountId: string,
  assetId: string
): Promise<VaultAddresses> {
  const maxAttempts = 5;
  const delayMs = 1000;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const addresses = await fireblocksProvider.vaults.addresses(send, vaultAccountId, assetId);

    if (addresses.listed) {
      return addresses;
    }

    if (attempt < maxAttempts) {
      await sleep(delayMs);
    }
  }

  return { listed: false };
}

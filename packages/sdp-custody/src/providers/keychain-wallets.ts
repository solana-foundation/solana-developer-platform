import type { CustodyClientHooks, KeychainCustodyProvider } from "#/client";
import type { CreatedWallet, CreateWalletRequest } from "#/provider";
import {
  normalizeCoinbaseCdpWalletId,
  normalizeIbmHavenWalletId,
  normalizeParaWalletId,
  normalizeTurnkeyWalletId,
  normalizeUtilaWalletId,
} from "#/provider-wallet-ids";
import {
  type ProvisionCoinbaseCdpOptions,
  provisionCoinbaseCdpAccount,
} from "#/providers/coinbase/provisioning";
import {
  createDfnsApiClient,
  createIbmHavenApiClient,
  type DfnsEnv,
  type IbmHavenEnv,
  normalizeDfnsWalletId,
} from "#/providers/dfns/client";
import { provisionParaWallet } from "#/providers/para/provisioning";
import { provisionTurnkeyPrivateKey } from "#/providers/turnkey/provisioning";
import { provisionUtilaWallet } from "#/providers/utila/provisioning";
import { createProvisioningRuntime } from "#/shared/runtime";
import { SigningError } from "#/signing";

// Temporary: these providers create wallets here until each has a custody provider definition.

/** The deployment settings the keychain providers create wallets with. */
export type KeychainProvisioningEnv = DfnsEnv &
  IbmHavenEnv & {
    COINBASE_CDP_API_KEY_ID?: string;
    COINBASE_CDP_API_KEY_SECRET?: string;
    COINBASE_CDP_WALLET_SECRET?: string;
    COINBASE_CDP_ACCOUNT_NAMESPACE?: string;
    ENVIRONMENT: string;
    PARA_API_KEY?: string;
    TURNKEY_API_PUBLIC_KEY?: string;
    TURNKEY_API_PRIVATE_KEY?: string;
    TURNKEY_ORGANIZATION_ID?: string;
    UTILA_SERVICE_ACCOUNT_EMAIL?: string;
    UTILA_SERVICE_ACCOUNT_PRIVATE_KEY?: string;
    UTILA_VAULT_ID?: string;
  };

type KeychainWalletCreate = (
  env: KeychainProvisioningEnv,
  request: CreateWalletRequest
) => Promise<CreatedWallet>;

const keychainWalletCreates = {
  coinbase_cdp: async (env, { organizationId, projectId, idempotencyKey }) => {
    // Every wallet gets a unique seed: every create provisions a fresh account, and a name
    // collision is an error rather than a silent reuse. A keyed create seeds the name with its
    // request id instead, so a retry resolves to the account the first attempt made: by CDP's
    // idempotency key, and past it by the name, which only that request can derive.
    const options: ProvisionCoinbaseCdpOptions = {
      orgId: organizationId,
      projectId,
      walletSeed: idempotencyKey === null ? crypto.randomUUID() : idempotencyKey,
      reuseExisting: idempotencyKey !== null,
    };
    if (idempotencyKey !== null) options.idempotencyKey = idempotencyKey;
    const provisioned = await provisionCoinbaseCdpAccount(
      createProvisioningRuntime(),
      {
        apiKeyId: env.COINBASE_CDP_API_KEY_ID,
        apiKeySecret: env.COINBASE_CDP_API_KEY_SECRET,
        walletSecret: env.COINBASE_CDP_WALLET_SECRET,
        accountScope: env.COINBASE_CDP_ACCOUNT_NAMESPACE?.trim() || env.ENVIRONMENT,
      },
      options
    );
    return {
      walletId: normalizeCoinbaseCdpWalletId(provisioned.address),
      address: provisioned.address,
    };
  },
  para: async (env, { organizationId, projectId }) => {
    const provisioned = await provisionParaWallet(
      createProvisioningRuntime(),
      { apiKey: env.PARA_API_KEY },
      { orgId: organizationId, projectId, orgSlug: organizationId }
    );
    return { walletId: normalizeParaWalletId(provisioned.walletId), address: provisioned.address };
  },
  turnkey: async (env, { organizationId }) => {
    const provisioned = await provisionTurnkeyPrivateKey(
      createProvisioningRuntime(),
      {
        apiPublicKey: env.TURNKEY_API_PUBLIC_KEY,
        apiPrivateKey: env.TURNKEY_API_PRIVATE_KEY,
        organizationId: env.TURNKEY_ORGANIZATION_ID,
      },
      { orgId: organizationId, orgSlug: organizationId }
    );
    return {
      walletId: normalizeTurnkeyWalletId(provisioned.privateKeyId),
      address: provisioned.address,
    };
  },
  dfns: async (env, { label }) => {
    const client = await createDfnsApiClient(env);
    const provisioned = await client.wallets.createWallet({
      body: label ? { name: label } : {},
    });
    if (!provisioned.id || !provisioned.address) {
      throw new SigningError("DFNS wallet creation returned incomplete payload", "NETWORK_ERROR");
    }
    return { walletId: normalizeDfnsWalletId(provisioned.id), address: provisioned.address };
  },
  ibm_haven: async (env, { label }) => {
    const client = await createIbmHavenApiClient(env);
    const provisioned = await client.wallets.createWallet({
      body: label ? { name: label } : {},
    });
    if (!provisioned.id || !provisioned.address) {
      throw new SigningError(
        "IBM Digital Asset Haven wallet creation returned incomplete payload",
        "NETWORK_ERROR"
      );
    }
    return { walletId: normalizeIbmHavenWalletId(provisioned.id), address: provisioned.address };
  },
  utila: async (env, { label }) => {
    // A new Solana sub-wallet inside the configured Utila vault.
    const provisioned = await provisionUtilaWallet(
      createProvisioningRuntime(),
      {
        serviceAccountEmail: env.UTILA_SERVICE_ACCOUNT_EMAIL,
        serviceAccountPrivateKeyPem: env.UTILA_SERVICE_ACCOUNT_PRIVATE_KEY,
        vaultId: env.UTILA_VAULT_ID,
      },
      label === null ? {} : { displayName: label }
    );
    return { walletId: normalizeUtilaWalletId(provisioned.walletId), address: provisioned.address };
  },
} satisfies Record<KeychainCustodyProvider, KeychainWalletCreate>;

/**
 * Creates a wallet under the deployment's account at a keychain provider. Admission is the
 * caller's: SDP's create checks run before this is called, and `hooks.admit` is never asked. Every
 * create is reported once through `hooks.onCall`.
 */
export async function createKeychainWallet(
  provider: KeychainCustodyProvider,
  env: KeychainProvisioningEnv,
  request: CreateWalletRequest,
  hooks: CustodyClientHooks
): Promise<CreatedWallet> {
  const startedAt = Date.now();
  let created: CreatedWallet;
  try {
    created = await keychainWalletCreates[provider](env, request);
  } catch (cause) {
    hooks.onCall({
      provider,
      operation: "wallet.create",
      durationMs: Date.now() - startedAt,
      outcome: "failed",
      cause,
    });
    throw cause;
  }
  hooks.onCall({
    provider,
    operation: "wallet.create",
    durationMs: Date.now() - startedAt,
    outcome: "succeeded",
    verdict: null,
  });
  return created;
}

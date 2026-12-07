/**
 * Signing Service
 *
 * Domain service for managing signing operations and provider resolution.
 * Handles DB-backed config resolution and Kit signer access for exact custody wallets.
 */

import { SigningError } from "@sdp/custody/signing";
import {
  type CustodyProvider,
  isManagedCustodyProviderWithoutSetup,
  type ManagedCustodyProviderWithoutSetup,
} from "@sdp/types/custody";
import type { MovementId, WaistMovement } from "@sdp/types/movements";
import { getBase58Codec } from "@solana/codecs";
import type { Address, TransactionSigner } from "@solana/kit";
import { createKeyPairSignerFromPrivateKeyBytes } from "@solana/signers";
import { getDb } from "@/db/client";
import { isCustodyWalletRequestRecorded } from "@/db/postgres-utils";
import { AppError } from "@/lib/errors";
import { assertTenantClaim, type TenantScope } from "@/lib/tenant-scope";
import type { SigningConfigRecord } from "@/services/adapters/signing";
import { assertLocalSigningAllowed } from "@/services/adapters/signing";
import type { WalletSignerFactory } from "@/services/custody/signing/admitted-signer";
import type { CustodyTransactionHandle } from "@/services/custody/signing/admitted-transaction-proposer";
import type {
  CustodyProposalCanceller,
  CustodyProposalReader,
  CustodyProposalRecovery,
  CustodyTransferHandle,
  TransferProposalIntent,
} from "@/services/custody/signing/admitted-transfer-proposer";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import { createSignerFromEncryptedConfig } from "@/services/custody/signing/provider-adapter-factory";
import {
  type LocalProviderConfig,
  type ProviderConfigRecord,
  parseConfigRecord,
} from "@/services/custody/signing/provider-config";
import {
  createProviderWallet,
  deleteProviderWallet,
} from "@/services/custody/signing/provider-wallet-lifecycle";
import type { SigningProposalObserver } from "@/services/custody/signing/signing-proposal-observer";
import { type CustodyCipher, createCustodyCipher } from "@/services/custody-cipher/cipher-router";
import {
  assertCustodyProviderCanCreateWallet,
  assertCustodyProviderCanDeleteWallet,
} from "@/services/custody-provider-lifecycle.service";
import {
  assertCustodyProviderAvailable,
  assertCustodyProviderEnabled,
  assertCustodySetupAdmitted,
  assertManagedCustodyUseAllowed,
} from "@/services/provider-availability.service";
import {
  CustodyConfigStore,
  type CustodyConfigWallet,
  type CustodyWalletIdempotency,
  type ProviderConfigRecorder,
  type WalletPurpose,
} from "@/services/stores/custody-config.store";
import type { Env } from "@/types/env";

const base58 = getBase58Codec();

/**
 * Store interface for signing configuration records.
 * Abstracted to decouple from the underlying database implementation.
 */
export interface SigningConfigStore {
  listActive(orgId: string, projectId: string): Promise<SigningConfigRecord[]>;
  findActiveByProvider(
    orgId: string,
    projectId: string,
    provider: SigningConfiguration["provider"]
  ): Promise<SigningConfigRecord | null>;
  getById(configId: string): Promise<SigningConfigRecord | null>;
}

/**
 * Signing configuration (union of provider-specific configs)
 */
export interface SigningConfiguration {
  provider: CustodyProvider;
}

/**
 * Options for initializing org signing with local provider.
 */
export interface InitLocalSigningOptions {
  /** Optional label for the root wallet */
  walletLabel?: string;
  recordProviderConnected: ProviderConfigRecorder;
}

/**
 * Result of initializing org signing.
 */
export interface InitSigningResult {
  configId: string;
  publicKey: Address;
  walletId: string;
}

/**
 * Domain service for signing operations.
 * Manages provider resolution, initialization, and async signing coordination.
 */
export class SigningService {
  private custodyCipher: CustodyCipher | null = null;
  private readonly runtimeTargets: CustodyRuntimeTargets;

  constructor(
    private configStore: SigningConfigStore & {
      saveProviderConfig: CustodyConfigStore["saveProviderConfig"];
      createWallet: CustodyConfigStore["createWallet"];
      getWallets: CustodyConfigStore["getWallets"];
      deactivateWallet: CustodyConfigStore["deactivateWallet"];
      deactivateWalletIfNotLast: CustodyConfigStore["deactivateWalletIfNotLast"];
      reactivateWallet: CustodyConfigStore["reactivateWallet"];
    },
    private env: Env
  ) {
    this.runtimeTargets = new CustodyRuntimeTargets(getDb(env), env);
  }

  /**
   * Get the encryption service, lazily initialized.
   * Required for storing encrypted private keys.
   */
  private getCustodyCipher(): CustodyCipher {
    if (!this.custodyCipher) {
      this.custodyCipher = createCustodyCipher(this.env);
    }
    return this.custodyCipher;
  }

  /**
   * Refuses using a Managed custody config unless the (provider, managed) pair is
   * in the release channel, the config's project allows Managed custody
   * (Production is BYOK only) and the organization has the provider enabled.
   * Every Managed use but wallet creation passes here before any decrypt or
   * provider call: wallet deletion, and the adapter every signer and public-key
   * read builds. Creation calls the two halves itself, around its config lookup. The channel and environment refusals keep their 403s; the
   * entitlement refusal is a signing error.
   *
   * @param config - The Managed config about to be used.
   */
  private async assertManagedConfigUsable(config: SigningConfigRecord): Promise<void> {
    await this.assertManagedModeAdmitted(config);
    await this.assertManagedProviderEnabled(config);
  }

  /**
   * The channel and environment half of `assertManagedConfigUsable`: refuses
   * Managed custody for `provider` unless the (provider, managed) pair is in the
   * release channel and the project allows Managed custody. Wallet creation runs
   * it before looking the config up, so those refusals answer with their 403s
   * whether or not a config exists.
   */
  private async assertManagedModeAdmitted(
    scope: Pick<SigningConfigRecord, "organizationId" | "projectId" | "provider">
  ): Promise<void> {
    const { organizationId, projectId, provider } = scope;
    assertCustodyProviderAvailable(this.env, provider, "managed");
    await assertManagedCustodyUseAllowed(getDb(this.env), { organizationId, projectId, provider });
  }

  private async assertManagedProviderEnabled(config: SigningConfigRecord): Promise<void> {
    const { organizationId, provider } = config;
    try {
      await assertCustodyProviderEnabled(this.env, getDb(this.env), organizationId, provider);
    } catch (error) {
      if (error instanceof AppError) {
        throw new SigningError(error.message, "INVALID_REQUEST", error);
      }
      throw error;
    }
  }

  async getConfigurationByProvider(
    orgId: string,
    projectId: string,
    provider: SigningConfiguration["provider"]
  ): Promise<SigningConfigRecord | null> {
    return this.configStore.findActiveByProvider(orgId, projectId, provider);
  }

  /**
   * Atomically persist a freshly provisioned provider: the config row with
   * its full encrypted payload and the first wallet record land in one
   * transaction, so the config is never readable in a partially initialized
   * state.
   */
  private async persistInitializedProvider(params: {
    orgId: string;
    projectId: string;
    configJson: LocalProviderConfig;
    walletId: string;
    publicKey: Address;
    walletLabel: string;
    recordProviderConnected: ProviderConfigRecorder;
  }): Promise<InitSigningResult> {
    const provider = params.configJson.provider;

    const { configId } = await this.configStore.saveProviderConfig(
      {
        orgId: params.orgId,
        projectId: params.projectId,
        provider,
        configJson: params.configJson,
        wallet: {
          walletId: params.walletId,
          publicKey: params.publicKey,
          label: params.walletLabel,
          purpose: "transfer",
        },
      },
      params.recordProviderConnected
    );

    return {
      configId,
      publicKey: params.publicKey,
      walletId: params.walletId,
    };
  }

  /**
   * Initialize signing for an organization with the local provider.
   *
   * Generates a new keypair, encrypts the private key, and stores
   * the configuration in the database.
   *
   * @param orgId - Organization ID
   * @param projectId - The project that owns the config
   * @param options - Optional configuration options
   * @returns The new config ID, public key, and wallet ID
   */
  async initializeLocalSigning(
    orgId: string,
    projectId: string,
    options: InitLocalSigningOptions
  ): Promise<InitSigningResult> {
    assertLocalSigningAllowed(this.env);
    // Check if an active config already exists for this provider.
    const existing = await this.configStore.findActiveByProvider(orgId, projectId, "local");
    if (existing) {
      throw new SigningError(
        `Signing already initialized for org ${orgId} project ${projectId}`,
        "ALREADY_INITIALIZED"
      );
    }

    // Generate a new extractable keypair from a random private key seed.
    const privateKeySeed = crypto.getRandomValues(new Uint8Array(32));
    const keypair = await createKeyPairSignerFromPrivateKeyBytes(privateKeySeed);

    const publicKeyBytes = new Uint8Array(
      (await crypto.subtle.exportKey("raw", keypair.keyPair.publicKey)) as ArrayBuffer
    );
    const privateKeyBytes = new Uint8Array(64);
    privateKeyBytes.set(privateKeySeed);
    privateKeyBytes.set(publicKeyBytes, 32);
    const privateKeyBase58 = base58.decode(privateKeyBytes);

    // Encrypt the private key for storage
    const cipher = this.getCustodyCipher();
    const encryptedKey = await cipher.encrypt(orgId, privateKeyBase58);

    // Create config with encrypted private key
    const configJson: LocalProviderConfig = {
      provider: "local",
      encryptedPrivateKey: encryptedKey,
    };

    return this.persistInitializedProvider({
      orgId,
      projectId,
      configJson,
      walletId: keypair.address,
      publicKey: keypair.address,
      walletLabel: options.walletLabel ?? "Root Signing Wallet",
      recordProviderConnected: options.recordProviderConnected,
    });
  }

  /**
   * Provision a new wallet under the project's Managed config for the named provider.
   * A project holds one active config per provider, so the provider names it exactly.
   * A provider with no setup step gets that config from its first create, under the
   * setup gate; racing first creates converge on one config row.
   *
   * Providers that support wallet lifecycle are controlled by provider capability flags.
   *
   * @param orgId - The organization that owns the project.
   * @param projectId - The project whose config the wallet lives under.
   * @param params - The wallet to create.
   * @param params.provider - The provider whose Managed config owns the new wallet.
   * @param params.label - Optional wallet label.
   * @param params.purpose - What the wallet is for.
   * @param params.idempotency - A keyed request's derived request id (sent to
   *   providers that dedupe on one) and fingerprint, recorded on the row.
   * @param params.recordProviderConnected - Runs the config write when this create makes
   *   the config, so the config and its audit entry commit together, before the provider call.
   * @returns The persisted config wallet.
   */
  async createWallet(
    orgId: string,
    projectId: string,
    params: {
      provider: SigningConfiguration["provider"];
      label?: string;
      purpose: WalletPurpose;
      idempotency?: CustodyWalletIdempotency | null;
      recordProviderConnected: ProviderConfigRecorder;
    }
  ): Promise<CustodyConfigWallet> {
    await this.assertManagedModeAdmitted({
      organizationId: orgId,
      projectId,
      provider: params.provider,
    });
    const config = await this.resolveWalletConfig(
      orgId,
      projectId,
      params.provider,
      params.recordProviderConnected
    );
    await this.assertManagedProviderEnabled(config);

    assertCustodyProviderCanCreateWallet(config.provider);

    const parsed = await parseConfigRecord(this.env, orgId, config, this.getCustodyCipher());

    const { walletId, publicKey } = await createProviderWallet({
      env: this.env,
      orgId,
      projectId,
      params: {
        label: params.label,
        requestId: params.idempotency?.requestId,
      },
      parsed,
    });

    let wallet: CustodyConfigWallet;
    try {
      wallet = await this.configStore.createWallet(config.id, {
        walletId,
        publicKey,
        label: params.label,
        purpose: params.purpose,
        idempotency: params.idempotency,
      });
    } catch (error) {
      // The route answers this one from the row the other attempt recorded.
      if (
        await isCustodyWalletRequestRecorded(
          getDb(this.env),
          error,
          params.idempotency?.requestId ?? null
        )
      ) {
        throw error;
      }
      // No database text in the message: it reaches the caller.
      throw new SigningError(
        "Failed to persist wallet record",
        "NETWORK_ERROR",
        error instanceof Error ? error : undefined
      );
    }

    return wallet;
  }

  private async resolveWalletConfig(
    orgId: string,
    projectId: string,
    provider: SigningConfiguration["provider"],
    recordProviderConnected: ProviderConfigRecorder
  ): Promise<SigningConfigRecord> {
    const existing = await this.configStore.findActiveByProvider(orgId, projectId, provider);
    if (existing) {
      return existing;
    }
    if (!isManagedCustodyProviderWithoutSetup(provider)) {
      throw new SigningError(`Custody not initialized for provider: ${provider}`, "NOT_FOUND");
    }
    await assertCustodySetupAdmitted(this.env, getDb(this.env), {
      organizationId: orgId,
      projectId,
      provider,
      mode: "managed",
    });
    const configJson: Extract<
      ProviderConfigRecord,
      { provider: ManagedCustodyProviderWithoutSetup }
    > = { provider };
    await this.configStore.saveProviderConfig(
      { orgId, projectId, provider, configJson },
      recordProviderConnected
    );
    const config = await this.configStore.findActiveByProvider(orgId, projectId, provider);
    if (!config) {
      throw new SigningError(`Custody not initialized for provider: ${provider}`, "NOT_FOUND");
    }
    return config;
  }

  /**
   * Delete a wallet from the config that owns it.
   *
   * Deletion support is provider-dependent. Providers without delete capability
   * will return INVALID_REQUEST.
   *
   * @param orgId - The organization that owns the project.
   * @param projectId - The project the wallet belongs to.
   * @param params - The wallet to delete.
   * @param params.walletId - The provider wallet ID.
   * @param params.configId - The config that owns the wallet row.
   * @param params.provider - When set, asserted against the owning config's provider.
   */
  async deleteWallet(
    orgId: string,
    projectId: string,
    params: {
      walletId: string;
      configId: string;
      provider?: SigningConfiguration["provider"];
    }
  ): Promise<void> {
    const config = await this.configStore.getById(params.configId);
    if (!config) {
      throw new SigningError("Custody wallet not found", "WALLET_NOT_FOUND");
    }
    if (config.organizationId !== orgId || config.projectId !== projectId) {
      throw new SigningError("Custody wallet not found", "WALLET_NOT_FOUND");
    }
    if (params.provider && params.provider !== config.provider) {
      throw new SigningError("Provider does not match custody wallet", "INVALID_REQUEST");
    }

    await this.assertManagedConfigUsable(config);
    assertCustodyProviderCanDeleteWallet(config.provider);

    const wallets = await this.configStore.getWallets(config.id);
    const targetWallet = wallets.find((wallet) => wallet.walletId === params.walletId);
    if (!targetWallet) {
      throw new SigningError("Custody wallet not found", "WALLET_NOT_FOUND");
    }

    const parsed = await parseConfigRecord(this.env, orgId, config, this.getCustodyCipher());
    const deactivateResult = await this.configStore.deactivateWalletIfNotLast(
      config.id,
      targetWallet.walletId
    );
    if (deactivateResult === "wallet_not_found") {
      throw new SigningError("Custody wallet not found", "WALLET_NOT_FOUND");
    }
    if (deactivateResult === "last_wallet") {
      throw new SigningError(
        "Cannot delete the last wallet for an active custody provider",
        "INVALID_REQUEST"
      );
    }

    try {
      await deleteProviderWallet({
        env: this.env,
        walletId: targetWallet.walletId,
        parsed,
      });
    } catch (error) {
      await this.configStore.reactivateWallet(config.id, targetWallet.walletId);
      if (error instanceof SigningError) {
        throw error;
      }
      throw error;
    }
  }

  private async getSignerForConfig(
    orgId: string,
    config: SigningConfigRecord
  ): Promise<WalletSignerFactory> {
    await this.assertManagedConfigUsable(config);
    return createSignerFromEncryptedConfig(this.env, orgId, config, this.getCustodyCipher());
  }

  /**
   * The public key of one of the project's active Managed config wallets. The
   * config's signer is built first, so a provider the release channel or the
   * organization's entitlements leave out is refused before the key is answered.
   *
   * @param orgId - The organization that owns the project.
   * @param projectId - The project the wallet belongs to.
   * @param walletId - The provider wallet ID.
   * @returns The wallet's Solana address.
   */
  async getPublicKey(orgId: string, projectId: string, walletId: string): Promise<Address> {
    const walletRow = await getDb(this.env)
      .prepare(
        `SELECT c.id as custody_config_id, w.public_key as wallet_public_key
         FROM custody_wallets w
         JOIN custody_configs c ON c.id = w.custody_config_id
         WHERE c.organization_id = ?
           AND c.project_id = ?
           AND w.wallet_id = ?
           AND c.status = 'active'
           AND w.status = 'active'
         ORDER BY c.updated_at DESC, c.id DESC
         LIMIT 1`
      )
      .bind(orgId, projectId, walletId)
      .first<{ custody_config_id: string; wallet_public_key: string }>();

    if (!walletRow) {
      throw new SigningError("Custody wallet not found", "WALLET_NOT_FOUND");
    }

    const config = await this.configStore.getById(walletRow.custody_config_id);
    if (!config || config.organizationId !== orgId || config.status !== "active") {
      throw new SigningError("Custody configuration not found", "WALLET_NOT_FOUND");
    }

    await this.getSignerForConfig(orgId, config);
    return walletRow.wallet_public_key as Address;
  }

  async admitRuntimeExecution(
    orgId: string,
    projectId: string,
    custodyWalletId: string
  ): Promise<void> {
    return this.runtimeTargets.admitRuntimeExecution({
      organizationId: orgId,
      projectId,
      custodyWalletId,
    });
  }

  async getTransactionSignerForWalletRecord(
    orgId: string,
    projectId: string,
    custodyWalletId: string,
    movement: MovementId
  ): Promise<TransactionSigner> {
    return this.runtimeTargets.getTransactionSignerForWalletRecord(
      orgId,
      projectId,
      custodyWalletId,
      movement,
      (organizationId, config) => this.getSignerForConfig(organizationId, config)
    );
  }

  /** How this wallet signs a transaction SDP built: its signer, or a sign-only proposer. */
  async getTransactionHandleForWalletRecord(
    orgId: string,
    projectId: string,
    custodyWalletId: string,
    movement: WaistMovement<"earn">
  ): Promise<CustodyTransactionHandle> {
    return this.runtimeTargets.getTransactionHandleForWalletRecord(
      orgId,
      projectId,
      custodyWalletId,
      movement
    );
  }

  /** How this wallet makes a transfer: its signer, or a transfer proposer (PRO-2435 D2). */
  async getTransferHandleForWalletRecord(
    orgId: string,
    projectId: string,
    custodyWalletId: string,
    movement: MovementId
  ): Promise<CustodyTransferHandle> {
    return this.runtimeTargets.getTransferHandleForWalletRecord(
      orgId,
      projectId,
      custodyWalletId,
      movement
    );
  }

  /** Read-only recovery for a recorded proposal; it can never create a transfer. */
  async getTransferProposalReaderForWalletRecord(
    orgId: string,
    projectId: string,
    custodyWalletId: string,
    binding: TransferProposalIntent & { sourceAddress: string | null }
  ): Promise<CustodyProposalReader> {
    return this.runtimeTargets.getTransferProposalReaderForWalletRecord(
      orgId,
      projectId,
      custodyWalletId,
      binding
    );
  }

  /** Recovery capabilities for trusted workers; construction never admits new execution. */
  async getTransferProposalRecoveryForWalletRecord(
    orgId: string,
    projectId: string,
    custodyWalletId: string,
    binding: TransferProposalIntent & { sourceAddress: string | null },
    movement: MovementId
  ): Promise<CustodyProposalRecovery> {
    return this.runtimeTargets.getTransferProposalRecoveryForWalletRecord(
      orgId,
      projectId,
      custodyWalletId,
      binding,
      movement
    );
  }

  /** Read-and-cancel recovery for a recorded proposal; it can never create a transfer. */
  async getTransferProposalCancellerForWalletRecord(
    orgId: string,
    projectId: string,
    custodyWalletId: string,
    binding: TransferProposalIntent & { sourceAddress: string | null }
  ): Promise<CustodyProposalCanceller> {
    return this.runtimeTargets.getTransferProposalCancellerForWalletRecord(
      orgId,
      projectId,
      custodyWalletId,
      binding
    );
  }

  async getSigningProposalObserverForWalletRecord(
    orgId: string,
    projectId: string,
    custodyWalletId: string,
    binding: TransferProposalIntent & { sourceAddress: string | null }
  ): Promise<SigningProposalObserver> {
    return this.runtimeTargets.getSigningProposalObserverForWalletRecord(
      orgId,
      projectId,
      custodyWalletId,
      binding
    );
  }

  /**
   * The project's active Managed custody configs, most recently updated first.
   *
   * @param orgId - The organization that owns the project.
   * @param projectId - The project whose configs are listed.
   * @returns The active configs.
   */
  async getConfigurations(orgId: string, projectId: string): Promise<SigningConfigRecord[]> {
    return this.configStore.listActive(orgId, projectId);
  }
}

/**
 * Create a SigningService instance from environment bindings.
 *
 * This factory wires up the Postgres-backed stores and creates a fully
 * functional SigningService ready for use in request handlers.
 *
 * @param env - API process environment
 * @returns Configured SigningService instance
 */
export function createSigningService(env: Env, scope?: TenantScope): SigningService {
  const configStore = new CustodyConfigStore(getDb(env), env);
  const service = new SigningService(configStore, env);

  if (!scope) {
    return service;
  }

  const tenantMethods = new Set([
    "getConfigurationByProvider",
    "initializeLocalSigning",
    "createWallet",
    "deleteWallet",
    "getPublicKey",
    "admitRuntimeExecution",
    "getTransactionSignerForWalletRecord",
    "getTransferHandleForWalletRecord",
    "getTransactionHandleForWalletRecord",
    "getTransferProposalReaderForWalletRecord",
    // biome-ignore lint/security/noSecrets: tenant-scoped method name, not a credential.
    "getTransferProposalRecoveryForWalletRecord",
    "getTransferProposalCancellerForWalletRecord",
    // biome-ignore lint/security/noSecrets: tenant-scoped method name, not a credential.
    "getSigningProposalObserverForWalletRecord",
    "getConfigurations",
  ]);

  return new Proxy(service, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function" || !tenantMethods.has(String(property))) {
        return value;
      }

      return (...args: [organizationId: string, projectId: string, ...rest: unknown[]]) => {
        assertTenantClaim(
          scope,
          { organizationId: args[0], projectId: args[1] },
          `SigningService.${String(property)}`
        );
        return Reflect.apply(value, target, args);
      };
    },
  });
}

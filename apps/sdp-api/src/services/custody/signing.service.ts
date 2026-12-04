/**
 * Signing Service
 *
 * Domain service for managing signing operations and provider resolution.
 * Handles DB-backed config resolution and Kit signer access for exact custody wallets.
 */

import { SigningError } from "@sdp/custody/signing";
import { type CustodyProvider, isCustodyProvider } from "@sdp/types/custody";
import type { MovementId, WaistMovement } from "@sdp/types/movements";
import type { Address, TransactionSigner } from "@solana/kit";
import { getDb } from "@/db/client";
import { isCustodyWalletRequestRecorded, isPostgresUniqueViolation } from "@/db/postgres-utils";
import { AppError, conflict } from "@/lib/errors";
import { assertTenantClaim, type TenantScope } from "@/lib/tenant-scope";
import type { WalletSignerFactory } from "@/services/custody/signing/admitted-signer";
import type { CustodyTransactionHandle } from "@/services/custody/signing/admitted-transaction-proposer";
import type {
  CustodyProposalCanceller,
  CustodyProposalReader,
  CustodyProposalRecovery,
  CustodyTransferHandle,
  TransferProposalIntent,
} from "@/services/custody/signing/admitted-transfer-proposer";
import {
  CustodyRuntimeTargets,
  type ManagedScope,
} from "@/services/custody/signing/custody-runtime-target";
import { createManagedSigner } from "@/services/custody/signing/provider-adapter-factory";
import type { ProviderConfigRecord } from "@/services/custody/signing/provider-config";
import {
  createProviderWallet,
  deleteProviderWallet,
} from "@/services/custody/signing/provider-wallet-lifecycle";
import type { SigningProposalObserver } from "@/services/custody/signing/signing-proposal-observer";
import { assertCustodyProviderCanDeleteWallet } from "@/services/custody-provider-lifecycle.service";
import {
  assertCustodyProviderAvailable,
  assertCustodyProviderEnabled,
  assertCustodySetupAdmitted,
  assertManagedCustodyUseAllowed,
} from "@/services/provider-availability.service";
import {
  CustodyConfigStore,
  type CustodyWalletIdempotency,
  type ManagedCustodyWallet,
  type WalletPurpose,
} from "@/services/stores/custody-config.store";
import type { Env } from "@/types/env";

/**
 * Signing configuration (union of provider-specific configs)
 */
export interface SigningConfiguration {
  provider: CustodyProvider;
}

/**
 * Domain service for signing operations.
 * Manages provider resolution, initialization, and async signing coordination.
 */
export class SigningService {
  private readonly runtimeTargets: CustodyRuntimeTargets;

  constructor(
    private configStore: Pick<
      CustodyConfigStore,
      "createWallet" | "getWallets" | "deactivateWallet" | "reactivateWallet"
    >,
    private env: Env
  ) {
    this.runtimeTargets = new CustodyRuntimeTargets(getDb(env), env);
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
  private async assertManagedConfigUsable(scope: ManagedScope): Promise<void> {
    await this.assertManagedModeAdmitted(scope);
    await this.assertManagedProviderEnabled(scope);
  }

  /**
   * The channel and environment half of `assertManagedConfigUsable`: refuses
   * Managed custody for `provider` unless the (provider, managed) pair is in the
   * release channel and the project allows Managed custody. Wallet creation runs
   * it before looking the config up, so those refusals answer with their 403s
   * whether or not a config exists.
   */
  private async assertManagedModeAdmitted(scope: ManagedScope): Promise<void> {
    const { organizationId, projectId, provider } = scope;
    assertCustodyProviderAvailable(this.env, provider, "managed");
    await assertManagedCustodyUseAllowed(getDb(this.env), { organizationId, projectId, provider });
  }

  private async assertManagedProviderEnabled(scope: ManagedScope): Promise<void> {
    const { organizationId, provider } = scope;
    try {
      await assertCustodyProviderEnabled(this.env, getDb(this.env), organizationId, provider);
    } catch (error) {
      if (error instanceof AppError) {
        throw new SigningError(error.message, "INVALID_REQUEST", error);
      }
      throw error;
    }
  }

  /**
   * Provision a new Managed wallet for the named provider. Managed custody has no setup step, so
   * every create passes the whole Managed admission: release channel, project environment, setup
   * gate and the organization's provider entitlement.
   *
   * A provider with no create handler refuses. A provider that holds one wallet per project
   * (local) creates it at the same id every time, so a second create is refused with 409.
   *
   * @param orgId - The organization that owns the project.
   * @param projectId - The project the wallet belongs to.
   * @param params - The wallet to create.
   * @param params.provider - The Managed provider that holds the new wallet.
   * @param params.label - Optional wallet label.
   * @param params.purpose - What the wallet is for.
   * @param params.idempotency - A keyed request's derived request id (sent to
   *   providers that dedupe on one) and fingerprint, recorded on the row.
   * @returns The persisted wallet.
   */
  async createWallet(
    orgId: string,
    projectId: string,
    params: {
      provider: SigningConfiguration["provider"];
      label?: string;
      purpose: WalletPurpose;
      idempotency?: CustodyWalletIdempotency | null;
    }
  ): Promise<ManagedCustodyWallet> {
    const scope: ManagedScope = { organizationId: orgId, projectId, provider: params.provider };
    await this.assertManagedModeAdmitted(scope);
    await assertCustodySetupAdmitted(this.env, getDb(this.env), { ...scope, mode: "managed" });
    await this.assertManagedProviderEnabled(scope);

    const parsed: ProviderConfigRecord = { provider: params.provider };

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

    let wallet: ManagedCustodyWallet;
    try {
      wallet = await this.configStore.createWallet(scope, {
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
      // The provider answered with a wallet the project already holds: a one-wallet
      // provider (local) created again.
      if (isPostgresUniqueViolation(error)) {
        throw conflict(`The project already holds this ${params.provider} wallet`);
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

  /**
   * Delete one of the project's active Managed wallets.
   *
   * Deletion support is provider-dependent. Providers without delete capability
   * will return INVALID_REQUEST.
   *
   * @param orgId - The organization that owns the project.
   * @param projectId - The project the wallet belongs to.
   * @param params - The wallet to delete.
   * @param params.walletId - The provider wallet ID.
   * @param params.provider - The wallet row's provider.
   */
  async deleteWallet(
    orgId: string,
    projectId: string,
    params: {
      walletId: string;
      provider: SigningConfiguration["provider"];
    }
  ): Promise<void> {
    const scope: ManagedScope = { organizationId: orgId, projectId, provider: params.provider };

    await this.assertManagedConfigUsable(scope);
    assertCustodyProviderCanDeleteWallet(scope.provider);

    const wallets = await this.configStore.getWallets(scope);
    const targetWallet = wallets.find((wallet) => wallet.walletId === params.walletId);
    if (!targetWallet) {
      throw new SigningError("Custody wallet not found", "WALLET_NOT_FOUND");
    }

    const parsed: ProviderConfigRecord = { provider: scope.provider };
    await this.configStore.deactivateWallet(scope, targetWallet.walletId);

    try {
      await deleteProviderWallet({
        env: this.env,
        walletId: targetWallet.walletId,
        parsed,
      });
    } catch (error) {
      await this.configStore.reactivateWallet(scope, targetWallet.id);
      throw error;
    }
  }

  private async getManagedSigner(scope: ManagedScope): Promise<WalletSignerFactory> {
    await this.assertManagedConfigUsable(scope);
    return createManagedSigner(this.env, scope.provider);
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
        `SELECT w.provider, w.public_key AS wallet_public_key
         FROM custody_wallets w
         WHERE w.organization_id = ?
           AND w.project_id = ?
           AND w.custody_connection_id IS NULL
           AND w.wallet_id = ?
           AND w.status = 'active'
         ORDER BY w.created_at DESC, w.id DESC
         LIMIT 1`
      )
      .bind(orgId, projectId, walletId)
      .first<{ provider: string; wallet_public_key: string }>();

    if (!walletRow) {
      throw new SigningError("Custody wallet not found", "WALLET_NOT_FOUND");
    }

    if (!isCustodyProvider(walletRow.provider)) {
      throw new Error(`Custody wallet holds an unknown provider: ${walletRow.provider}`);
    }
    await this.getManagedSigner({ organizationId: orgId, projectId, provider: walletRow.provider });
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
      (scope) => this.getManagedSigner(scope)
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

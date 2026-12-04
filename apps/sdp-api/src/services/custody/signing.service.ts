import { SigningError } from "@sdp/custody/signing";
import type { CustodyProvider } from "@sdp/types/custody";
import { getDb } from "@/db/client";
import { isCustodyWalletRequestRecorded, isPostgresUniqueViolation } from "@/db/postgres-utils";
import { AppError, conflict } from "@/lib/errors";
import { assertTenantClaim, type TenantScope } from "@/lib/tenant-scope";
import {
  assertManagedModeAdmitted,
  assertManagedProviderEnabled,
  assertManagedUseAdmitted,
} from "@/services/custody/managed-custody";
import type { ManagedScope } from "@/services/custody/signing/custody-runtime-target";
import type { ProviderConfigRecord } from "@/services/custody/signing/provider-config";
import {
  createProviderWallet,
  deleteProviderWallet,
} from "@/services/custody/signing/provider-wallet-lifecycle";
import { assertCustodyProviderCanDeleteWallet } from "@/services/custody-provider-lifecycle.service";
import { assertCustodySetupAdmitted } from "@/services/provider-availability.service";
import {
  CustodyConfigStore,
  type CustodyWalletIdempotency,
  type ManagedCustodyWallet,
  type WalletPurpose,
} from "@/services/stores/custody-config.store";
import type { Env } from "@/types/env";

export class SigningService {
  constructor(
    private configStore: Pick<
      CustodyConfigStore,
      "createWallet" | "getWallets" | "deactivateWallet" | "reactivateWallet"
    >,
    private env: Env
  ) {}

  async createWallet(
    orgId: string,
    projectId: string,
    params: {
      provider: CustodyProvider;
      label?: string;
      purpose: WalletPurpose;
      idempotency?: CustodyWalletIdempotency | null;
    }
  ): Promise<ManagedCustodyWallet> {
    const scope: ManagedScope = { organizationId: orgId, projectId, provider: params.provider };
    await assertManagedModeAdmitted(this.env, scope);
    await assertCustodySetupAdmitted(this.env, getDb(this.env), { ...scope, mode: "managed" });
    await assertManagedProviderEnabled(this.env, scope);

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
      if (error instanceof AppError) {
        throw error;
      }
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

  async deleteWallet(
    orgId: string,
    projectId: string,
    params: {
      walletId: string;
      provider: CustodyProvider;
    }
  ): Promise<void> {
    const scope: ManagedScope = { organizationId: orgId, projectId, provider: params.provider };

    await assertManagedUseAdmitted(this.env, scope);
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
}

export function createSigningService(env: Env, scope?: TenantScope): SigningService {
  const configStore = new CustodyConfigStore(getDb(env));
  const service = new SigningService(configStore, env);

  if (!scope) {
    return service;
  }

  const tenantMethods = new Set(["createWallet", "deleteWallet"]);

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

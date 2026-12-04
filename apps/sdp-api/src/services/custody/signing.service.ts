import { SigningError } from "@sdp/custody/signing";
import type { CustodyProvider } from "@sdp/types/custody";
import { getDb } from "@/db/client";
import { assertTenantClaim, type TenantScope } from "@/lib/tenant-scope";
import { assertManagedUseAdmitted } from "@/services/custody/managed-custody";
import { createManagedWallet } from "@/services/custody/managed-wallets";
import type { ManagedScope } from "@/services/custody/signing/custody-runtime-target";
import { assertCustodyProviderCanDeleteWallet } from "@/services/custody-provider-lifecycle.service";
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
    return createManagedWallet(this.env, { organizationId: orgId, projectId, ...params });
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

    await this.configStore.deactivateWallet(scope, targetWallet.walletId);

    try {
      throw new SigningError(
        `Wallet deletion not supported for provider: ${scope.provider}`,
        "INVALID_REQUEST"
      );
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

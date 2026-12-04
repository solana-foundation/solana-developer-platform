import type { CreateWalletRequest } from "@sdp/custody/provider";
import { hasCustodyDefinition } from "@sdp/custody/registry";
import { SigningError } from "@sdp/custody/signing";
import { createWallet, type WalletCreateTarget } from "@sdp/custody/wallets";
import { CUSTODY_PROVIDER_CATALOG_BY_ID, type CustodyProvider } from "@sdp/types/custody";
import { getDb } from "@/db/client";
import { isCustodyWalletRequestRecorded, isPostgresUniqueViolation } from "@/db/postgres-utils";
import { AppError, conflict } from "@/lib/errors";
import {
  assertManagedModeAdmitted,
  assertManagedProviderEnabled,
} from "@/services/custody/managed-custody";
import { walletCreateHooks } from "@/services/custody/signing/admitted-signer";
import type { ManagedScope } from "@/services/custody/signing/custody-runtime-target";
import { createCustodySender } from "@/services/custody/signing/custody-sender";
import { managedSenderCredential } from "@/services/custody/signing/provider-config";
import { assertCustodySetupAdmitted } from "@/services/provider-availability.service";
import {
  CustodyConfigStore,
  type CustodyWalletIdempotency,
  type ManagedCustodyWallet,
  type WalletPurpose,
} from "@/services/stores/custody-config.store";
import type { Env } from "@/types/env";

/**
 * The Privy `external_id` for a keyed wallet create. Privy holds one external
 * id per wallet in an app, so a retry finds the wallet even after its
 * idempotency window.
 */
export function privyWalletExternalId(requestId: string): string {
  return `sdp_cw_${requestId}`;
}

export async function createManagedWallet(
  env: Env,
  params: {
    organizationId: string;
    projectId: string;
    provider: CustodyProvider;
    label?: string;
    purpose: WalletPurpose;
    /**
     * Derived from the request's Idempotency-Key, scoped to the tenant and credential.
     * Providers that dedupe on a request id receive it, so a retry after a crash is answered
     * with the wallet the first attempt made.
     */
    idempotency?: CustodyWalletIdempotency | null;
  }
): Promise<ManagedCustodyWallet> {
  const { organizationId, projectId, provider } = params;
  const scope: ManagedScope = { organizationId, projectId, provider };
  await assertManagedModeAdmitted(env, scope);
  await assertCustodySetupAdmitted(env, getDb(env), { ...scope, mode: "managed" });
  await assertManagedProviderEnabled(env, scope);

  const requestId = params.idempotency ? params.idempotency.requestId : null;
  const request: CreateWalletRequest = {
    organizationId,
    projectId,
    idempotencyKey: requestId,
    externalId: requestId === null ? null : privyWalletExternalId(requestId),
    displayName: `sdp-${organizationId}`,
  };
  const target = managedWalletTarget(
    env,
    provider,
    params.label === undefined ? null : params.label
  );
  const { walletId, address } = await withProvisioningError(provider, async () =>
    createWallet(await target(), request, walletCreateHooks("managed"))
  );

  try {
    return await new CustodyConfigStore(getDb(env)).createWallet(scope, {
      walletId,
      publicKey: address,
      label: params.label,
      purpose: params.purpose,
      idempotency: params.idempotency,
    });
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    // The route answers this one from the row the other attempt recorded.
    if (await isCustodyWalletRequestRecorded(getDb(env), error, requestId)) {
      throw error;
    }
    // The provider answered with a wallet the project already holds: a one-wallet
    // provider (local) created again.
    if (isPostgresUniqueViolation(error)) {
      throw conflict(`The project already holds this ${provider} wallet`);
    }
    // No database text in the message: it reaches the caller.
    throw new SigningError(
      "Failed to persist wallet record",
      "NETWORK_ERROR",
      error instanceof Error ? error : undefined
    );
  }
}

// The deployment credential is read here, before the provider is reached, so a missing one is
// refused as it is; the returned step reaches the provider inside the provisioning error.
function managedWalletTarget(
  env: Env,
  provider: CustodyProvider,
  label: string | null
): () => Promise<WalletCreateTarget> {
  if (hasCustodyDefinition(provider)) {
    const credential = managedSenderCredential(env, provider);
    return async () => ({
      provider: credential.provider,
      sender: await createCustodySender(credential),
    });
  }
  return async () => ({ provider, env, label });
}

async function withProvisioningError<T>(
  provider: CustodyProvider,
  run: () => Promise<T>
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof SigningError) {
      throw error;
    }

    throw new SigningError(
      `Failed to provision ${CUSTODY_PROVIDER_CATALOG_BY_ID[provider].label} wallet`,
      "NETWORK_ERROR",
      error instanceof Error ? error : undefined
    );
  }
}

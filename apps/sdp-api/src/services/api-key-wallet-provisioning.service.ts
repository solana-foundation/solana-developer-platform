import type { CustodyWalletOwnerTarget, CustodyWalletPurpose } from "@sdp/types/custody";
import type { Context } from "hono";
import type { DatabaseClient } from "@/db/client";
import { logManagedProviderConnected } from "@/services/custody/provider-connected-audit";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import { createSigningService } from "@/services/custody/signing.service";
import type { Env } from "@/types/env";

/**
 * Provision a new custody wallet under the provider account the caller names:
 * a BYOK connection, or the project's Managed config for a provider.
 *
 * @param db - Database client for the connection path.
 * @param env - API process environment.
 * @param params - The wallet to provision.
 * @param params.auditContext - Authenticated initiating request for wallet creation audit.
 * @param params.creationReason - Why the wallet is created, recorded on the audit intent.
 * @param params.organizationId - The organization that owns the project.
 * @param params.projectId - The project the wallet belongs to.
 * @param params.owner - The connection or Managed provider the wallet lives under.
 * @param params.label - Optional wallet label.
 * @param params.purpose - What the wallet is for.
 * @returns The new wallet's record ID and provider wallet ID.
 */
export async function provisionApiKeyWallet(
  db: DatabaseClient,
  env: Env,
  params: {
    auditContext: Context<{ Bindings: Env }>;
    creationReason: "dvp_settlement_authority";
    organizationId: string;
    projectId: string;
    owner: CustodyWalletOwnerTarget;
    label?: string;
    purpose: CustodyWalletPurpose;
  }
): Promise<{ id: string; walletId: string }> {
  if (params.owner.connectionId !== undefined) {
    return new CustodyRuntimeTargets(db, env).createConnectionWallet({
      auditContext: params.auditContext,
      creationReason: params.creationReason,
      organizationId: params.organizationId,
      projectId: params.projectId,
      connectionId: params.owner.connectionId,
      label: params.label,
      purpose: params.purpose,
    });
  }

  const { wallet, connectedConfigId } = await createSigningService(env).createWallet(
    params.organizationId,
    params.projectId,
    {
      provider: params.owner.provider,
      label: params.label,
      purpose: params.purpose,
    }
  );
  if (connectedConfigId !== null) {
    await logManagedProviderConnected(params.auditContext, {
      configId: connectedConfigId,
      provider: params.owner.provider,
      projectId: params.projectId,
    });
  }
  return wallet;
}

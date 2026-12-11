import { CUSTODY_PROVIDER_CAPABILITIES, type CustodyProvider } from "@sdp/types/custody";
import type { MovementId } from "@sdp/types/movements";
import { getDb } from "@/db/client";
import { badRequest, walletNotFound } from "@/lib/errors";
import type { Env } from "@/types/env";

/**
 * The movements a provider that cannot sign synchronously may execute itself. Everything else —
 * sponsored fee payments, drains and one-off exits — keeps the synchronous lane, where the
 * signing and sponsorship waists refuse providers without synchronous capability.
 */
const ASYNC_EXECUTION_MOVEMENTS: ReadonlySet<MovementId> = new Set<MovementId>([
  "earn.deposit",
  "earn.withdraw",
  "earn.queued_withdraw_request",
  "earn.queued_withdraw_cancel",
]);

/**
 * Which lane a movement runs in for a provider: "async" only when the provider cannot sign
 * synchronously and the movement is one the provider may execute itself. A provider that signs
 * synchronously always runs the sync lane — even when it also offers async execution — so a
 * sponsored build never crosses into provider-owned execution.
 */
export function custodyProviderCanUseSponsorship(provider: CustodyProvider): boolean {
  return CUSTODY_PROVIDER_CAPABILITIES[provider].supportsSynchronousSigning;
}

export function custodyExecutionMode(
  provider: CustodyProvider,
  movement: MovementId
): "sync" | "async" {
  return !custodyProviderCanUseSponsorship(provider) && ASYNC_EXECUTION_MOVEMENTS.has(movement)
    ? "async"
    : "sync";
}

export async function custodyWalletExecutionMode(
  env: Env,
  scope: {
    organizationId: string;
    projectId: string;
    custodyWalletId: string;
    movement: MovementId;
  }
): Promise<"sync" | "async"> {
  const wallet = await getDb(env).queryOne<{ provider: CustodyProvider }>(
    "SELECT provider FROM custody_wallets WHERE id = ? AND organization_id = ? AND project_id = ?",
    [scope.custodyWalletId, scope.organizationId, scope.projectId]
  );
  if (wallet === null) throw walletNotFound();
  return custodyExecutionMode(wallet.provider, scope.movement);
}

export async function assertSynchronousCustodyWallet(
  env: Env,
  scope: {
    organizationId: string;
    projectId: string;
    custodyWalletId: string;
    movement: MovementId;
  }
): Promise<void> {
  const wallet = await getDb(env).queryOne<{ provider: CustodyProvider }>(
    "SELECT provider FROM custody_wallets WHERE id = ? AND organization_id = ? AND project_id = ?",
    [scope.custodyWalletId, scope.organizationId, scope.projectId]
  );
  if (wallet === null) throw walletNotFound();
  if (!custodyProviderCanUseSponsorship(wallet.provider))
    throw badRequest("This custody provider requires async transaction execution", {
      reason: "async_custody_required",
    });
}

import { asyncTransactionAdditionalBytes } from "@sdp/custody/client";
import { CUSTODY_PROVIDER_CAPABILITIES, type CustodyProvider } from "@sdp/types/custody";
import type { MovementId } from "@sdp/types/movements";
import { z } from "zod";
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

/** Synchronous signing is required for SDP sponsorship of the final transaction. */
export function custodyProviderCanUseSponsorship(provider: CustodyProvider): boolean {
  return CUSTODY_PROVIDER_CAPABILITIES[provider].supportsSynchronousSigning;
}

/**
 * Async-only providers execute admitted movements themselves. A provider with synchronous
 * signing stays in that lane even if it also offers async execution.
 */
export function custodyExecutionMode(
  provider: CustodyProvider,
  movement: MovementId
): "sync" | "async" {
  return !custodyProviderCanUseSponsorship(provider) && ASYNC_EXECUTION_MOVEMENTS.has(movement)
    ? "async"
    : "sync";
}

export const custodyExecutionProfileSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("sync") }),
  z.object({
    mode: z.literal("async"),
    additionalTransactionBytes: z.number().int().nonnegative(),
  }),
]);
export type CustodyExecutionProfile = z.infer<typeof custodyExecutionProfileSchema>;

export async function custodyWalletExecutionProfile(
  env: Env,
  scope: {
    organizationId: string;
    projectId: string;
    custodyWalletId: string;
    movement: MovementId;
  }
): Promise<CustodyExecutionProfile> {
  const wallet = await getDb(env).queryOne<{ provider: CustodyProvider }>(
    "SELECT provider FROM custody_wallets WHERE id = ? AND organization_id = ? AND project_id = ?",
    [scope.custodyWalletId, scope.organizationId, scope.projectId]
  );
  if (wallet === null) throw walletNotFound();
  return custodyExecutionMode(wallet.provider, scope.movement) === "async"
    ? {
        mode: "async",
        additionalTransactionBytes: asyncTransactionAdditionalBytes(wallet.provider),
      }
    : { mode: "sync" };
}

export async function custodyWalletExecutionMode(
  env: Env,
  scope: Parameters<typeof custodyWalletExecutionProfile>[1]
): Promise<"sync" | "async"> {
  return (await custodyWalletExecutionProfile(env, scope)).mode;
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

import { asyncTransactionAdditionalBytes } from "@sdp/custody/client";
import type { Action } from "@sdp/types/actions";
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
const ASYNC_EXECUTION_ACTIONS: ReadonlyMap<MovementId, Action> = new Map<MovementId, Action>([
  ["earn.deposit", "earn.execute"],
  ["earn.withdraw", "earn.execute"],
  ["earn.queued_withdraw_request", "earn.execute"],
  ["earn.queued_withdraw_cancel", "earn.execute"],
]);

/** Every provider-owned start or exit must recheck its initiating action before dispatch. */
export function asyncExecutionAction(movement: MovementId): Action | undefined {
  return ASYNC_EXECUTION_ACTIONS.get(movement);
}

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
  return !custodyProviderCanUseSponsorship(provider) && asyncExecutionAction(movement) !== undefined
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

interface WalletScope {
  organizationId: string;
  projectId: string;
  custodyWalletId: string;
}

async function walletProvider(env: Env, scope: WalletScope): Promise<CustodyProvider> {
  const wallet = await getDb(env).queryOne<{ provider: CustodyProvider }>(
    "SELECT provider FROM custody_wallets WHERE id = ? AND organization_id = ? AND project_id = ?",
    [scope.custodyWalletId, scope.organizationId, scope.projectId]
  );
  if (wallet === null) throw walletNotFound();
  return wallet.provider;
}

export async function custodyWalletExecutionProfile(
  env: Env,
  scope: WalletScope & { movement: MovementId }
): Promise<CustodyExecutionProfile> {
  return custodyExecutionProfile(await walletProvider(env, scope), scope.movement);
}

/** Reuse the scoped wallet's provider when the caller has already resolved it. */
export function custodyExecutionProfile(
  provider: CustodyProvider,
  movement: MovementId
): CustodyExecutionProfile {
  return custodyExecutionMode(provider, movement) === "async"
    ? {
        mode: "async",
        additionalTransactionBytes: asyncTransactionAdditionalBytes(provider),
      }
    : { mode: "sync" };
}

export async function custodyWalletExecutionMode(
  env: Env,
  scope: Parameters<typeof custodyWalletExecutionProfile>[1]
): Promise<"sync" | "async"> {
  return (await custodyWalletExecutionProfile(env, scope)).mode;
}

/** Refuses a wallet whose provider cannot sign synchronously, and returns its provider. */
export async function assertSynchronousCustodyWallet(
  env: Env,
  scope: WalletScope
): Promise<CustodyProvider> {
  const provider = await walletProvider(env, scope);
  if (!custodyProviderCanUseSponsorship(provider))
    throw badRequest("This custody provider requires async transaction execution", {
      reason: "async_custody_required",
    });
  return provider;
}

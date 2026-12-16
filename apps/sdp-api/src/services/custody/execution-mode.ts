import { asyncTransactionAdditionalBytes } from "@sdp/custody/client";
import type { Action } from "@sdp/types/actions";
import {
  CUSTODY_PROVIDER_CAPABILITIES,
  type CustodyProvider,
  canSignSynchronously,
  type WalletSigningMode,
} from "@sdp/types/custody";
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

/** Wallet approval takes precedence over a provider's direct signing capability. */
export function custodyExecutionMode(
  provider: CustodyProvider,
  movement: MovementId,
  signingMode: WalletSigningMode | null | undefined
): "sync" | "async" {
  if (canSignSynchronously(provider, signingMode)) return "sync";
  if (
    CUSTODY_PROVIDER_CAPABILITIES[provider].supportsAsyncTransactions &&
    asyncExecutionAction(movement) !== undefined
  )
    return "async";
  throw badRequest("This wallet cannot sign this transaction synchronously", {
    reason: "async_custody_required",
  });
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

async function walletSigning(env: Env, scope: WalletScope) {
  const wallet = await getDb(env).queryOne<{
    provider: CustodyProvider;
    signing_mode: WalletSigningMode | null;
  }>(
    "SELECT provider, signing_mode FROM custody_wallets WHERE id = ? AND organization_id = ? AND project_id = ?",
    [scope.custodyWalletId, scope.organizationId, scope.projectId]
  );
  if (wallet === null) throw walletNotFound();
  return wallet;
}

export async function custodyWalletExecutionProfile(
  env: Env,
  scope: WalletScope & { movement: MovementId }
): Promise<CustodyExecutionProfile> {
  const { provider, signing_mode } = await walletSigning(env, scope);
  return custodyExecutionMode(provider, scope.movement, signing_mode) === "async"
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

export async function assertSynchronousCustodyWallet(env: Env, scope: WalletScope): Promise<void> {
  const { provider, signing_mode } = await walletSigning(env, scope);
  if (!canSignSynchronously(provider, signing_mode))
    throw badRequest("This custody provider requires async transaction execution", {
      reason: "async_custody_required",
    });
}

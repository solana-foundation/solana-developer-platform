import { CUSTODY_PROVIDER_CAPABILITIES, type CustodyProvider } from "@sdp/types/custody";
import { getDb } from "@/db/client";
import { badRequest, walletNotFound } from "@/lib/errors";
import type { Env } from "@/types/env";

export async function custodyWalletExecutionMode(
  env: Env,
  scope: {
    organizationId: string;
    projectId: string;
    custodyWalletId: string;
  }
): Promise<"sync" | "async"> {
  const wallet = await getDb(env).queryOne<{ provider: CustodyProvider }>(
    "SELECT provider FROM custody_wallets WHERE id = ? AND organization_id = ? AND project_id = ?",
    [scope.custodyWalletId, scope.organizationId, scope.projectId]
  );
  if (wallet === null) throw walletNotFound();
  return CUSTODY_PROVIDER_CAPABILITIES[wallet.provider].supportsSynchronousSigning
    ? "sync"
    : "async";
}

export async function assertSynchronousCustodyWallet(
  env: Env,
  scope: {
    organizationId: string;
    projectId: string;
    custodyWalletId: string;
  }
): Promise<void> {
  if ((await custodyWalletExecutionMode(env, scope)) === "async")
    throw badRequest("This custody provider requires async transaction execution", {
      reason: "async_custody_required",
    });
}

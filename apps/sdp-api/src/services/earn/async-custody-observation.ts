import { currentClusterScope } from "@sdp/rpc/scope";
import { CUSTODY_PROVIDER_CAPABILITIES, type CustodyProvider } from "@sdp/types/custody";
import { getDb } from "@/db/client";
import { isAsyncCustodySignature } from "@/services/custody/signing/async-transaction-receipt";
import type { Env } from "@/types/env";

/** Current async executions and historical signed outboxes of async-only wallets are observation-only. */
export async function mustObserveCustodySignature(
  env: Env,
  organizationId: string,
  value: string
): Promise<boolean> {
  if (await isAsyncCustodySignature(env, organizationId, value)) return true;
  const environment = currentClusterScope().environment;
  const sources = await getDb(env).queryMany<{ provider: CustodyProvider }>(
    `SELECT DISTINCT wallet.provider FROM custody_wallets wallet JOIN (
       SELECT custody_wallet_id FROM earn_movements
       WHERE organization_id = ? AND environment = ? AND signature = ?
       UNION ALL
       SELECT request.custody_wallet_id FROM earn_vault_withdrawal_request_actions action
       JOIN earn_vault_withdrawal_requests request ON request.id = action.withdrawal_request_id
         AND request.organization_id = action.organization_id AND request.environment = action.environment
       WHERE action.organization_id = ? AND action.environment = ? AND action.signature = ?
     ) source ON source.custody_wallet_id = wallet.id WHERE wallet.organization_id = ?`,
    [organizationId, environment, value, organizationId, environment, value, organizationId]
  );
  return sources.some(
    ({ provider }) => !CUSTODY_PROVIDER_CAPABILITIES[provider].supportsSynchronousSigning
  );
}

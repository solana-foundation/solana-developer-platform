import { currentClusterScope } from "@sdp/rpc/scope";
import { CUSTODY_PROVIDER_CAPABILITIES, type CustodyProvider } from "@sdp/types/custody";
import { getDb } from "@/db/client";
import { asyncCustodySignatures } from "@/services/custody/signing/async-transaction-receipt";
import type { Env } from "@/types/env";

/** Current async executions and historical signed outboxes of async-only wallets are observation-only. */
export async function mustObserveCustodySignature(
  env: Env,
  organizationId: string,
  value: string
): Promise<boolean> {
  const { providerSignatures, legacySignatures } = await custodyRecoverySignatures(env, [
    { organizationId, signature: value },
  ]);
  return providerSignatures.has(value) || legacySignatures.has(value);
}

/** Provider-owned receipts cannot expire. Legacy outboxes can expire but cannot be resent. */
export async function custodyRecoverySignatures(
  env: Env,
  requests: readonly { organizationId: string; signature: string }[]
) {
  const providerSignatures = await asyncCustodySignatures(env, requests);
  const historical = requests.filter(({ signature }) => !providerSignatures.has(signature));
  return { providerSignatures, legacySignatures: await legacyCustodySignatures(env, historical) };
}

/** Inspect only source wallets that could be eligible for a local rebroadcast. */
export async function legacyCustodySignatures(
  env: Env,
  historical: readonly { organizationId: string; signature: string }[]
) {
  const legacySignatures = new Set<string>();
  if (historical.length > 0) {
    const environment = currentClusterScope().environment;
    const sources = await getDb(env).queryMany<{ signature: string; provider: CustodyProvider }>(
      `WITH requested AS (
         SELECT * FROM unnest(?::text[], ?::text[]) AS input(organization_id, signature)
       ), sources AS (
         SELECT movement.organization_id, movement.signature, movement.custody_wallet_id
         FROM requested JOIN earn_movements movement USING (organization_id, signature)
         WHERE movement.environment = ?
         UNION ALL
         SELECT action.organization_id, action.signature, request.custody_wallet_id
         FROM requested JOIN earn_vault_withdrawal_request_actions action USING (organization_id, signature)
         JOIN earn_vault_withdrawal_requests request ON request.id = action.withdrawal_request_id
           AND request.organization_id = action.organization_id AND request.environment = action.environment
         WHERE action.environment = ?
       )
       SELECT DISTINCT sources.signature, wallet.provider FROM sources JOIN custody_wallets wallet
         ON wallet.id = sources.custody_wallet_id AND wallet.organization_id = sources.organization_id`,
      [
        historical.map((row) => row.organizationId),
        historical.map((row) => row.signature),
        environment,
        environment,
      ]
    );
    for (const { signature, provider } of sources)
      if (!CUSTODY_PROVIDER_CAPABILITIES[provider].supportsSynchronousSigning)
        legacySignatures.add(signature);
  }
  return legacySignatures;
}

import type { SdpEnvironment } from "@sdp/types/api-keys";
import { PROJECT_STATUSES_THAT_MAY_AUTHENTICATE } from "@sdp/types/projects";
import { EARN_PROVIDERS, earnProviderDepositSettlement } from "@sdp/types/provider-access";
import type { DatabaseExecutor } from "@/db/client";
import { sqlLiteralList } from "@/db/postgres-utils";
import { pendingDepositIntervalSql } from "./earn-customer-routes.repository";
import { earnOrganizationIdsSql } from "./earn-organizations";

const atomic = EARN_PROVIDERS.filter((id) => earnProviderDepositSettlement(id) === "atomic");
const due = "COALESCE(o.deposit_scan_at, sdp_try_parse_timestamp(o.created_at))";

/** One admitted operation per signed message, even for repeat deposits into one vault. */
export interface DepositScan {
  id: string;
  organization_id: string;
  project_id: string;
  environment: SdpEnvironment;
  action_id: string;
  action_version: number;
  build_id: string;
  owner_address: string;
  prepared_epoch: number;
  lease: string;
  deposit_scan_before_signature: string | null;
  deposit_scan_until_signature: string | null;
  deposit_scan_head_signature: string | null;
}

/**
 * The customer watch can retire when a position opens. Keep looking for
 * other preparations independently, without ever scheduling execution.
 * Bound both ends of the index scan so old unsigned operations age out.
 */
export function claimDepositScans(
  db: DatabaseExecutor,
  environment: SdpEnvironment,
  previewOnly: boolean
) {
  return db.queryMany<DepositScan>(
    `WITH candidates AS (
       SELECT o.id, b.id AS build_id, b.owner_address,
              sdp_try_parse_timestamp(o.created_at) AS prepared
         FROM operations o
         JOIN earn_wallet_transactions b
           ON o.build_ref ->> 'kind' = 'earn.strategy_transaction'
          AND b.id = o.build_ref ->> 'id' AND b.organization_id = o.organization_id
          AND b.project_id = o.project_id AND b.environment = o.environment
          AND b.owner_address = o.source ->> 'ownerAddress'
          AND b.strategy_id = o.intent ->> 'strategyId'
         JOIN projects p ON p.id = o.project_id AND p.organization_id = o.organization_id
                        AND p.environment = o.environment
        WHERE o.environment = ? AND o.kind = 'earn.deposit' AND o.status = 'prepared'
          AND o.next_action ->> 'type' = 'sign_transaction'
          AND ${due} BETWEEN now() - interval '24 hours' AND now()
          AND sdp_try_parse_timestamp(o.created_at) >= now() - interval '24 hours'
          AND (o.claim_until IS NULL OR o.claim_until <= now())
          AND b.status = 'active' AND b.direction = 'deposit' AND b.movement_id IS NULL
          AND b.custody_wallet_id IS NULL AND b.fee_mode <> 'sponsored'
          AND b.provider IN (${sqlLiteralList(atomic)})
          AND p.status IN (${sqlLiteralList(PROJECT_STATUSES_THAT_MAY_AUTHENTICATE)})
          AND o.organization_id IN (${earnOrganizationIdsSql(previewOnly)})
          AND NOT EXISTS (SELECT 1 FROM operation_attempts a WHERE a.operation_id = o.id
                           AND a.execution_requested_at IS NOT NULL)
        ORDER BY ${due}, o.id LIMIT 64 FOR UPDATE OF o SKIP LOCKED
     )
     UPDATE operations o SET deposit_scan_at = now() + ${pendingDepositIntervalSql("c.prepared")}
       FROM candidates c WHERE o.id = c.id
       RETURNING o.id, o.organization_id, o.project_id, o.environment, o.action_id,
                 o.action_version, c.build_id, c.owner_address,
                 extract(epoch FROM c.prepared)::double precision AS prepared_epoch,
                 o.deposit_scan_at::text AS lease, o.deposit_scan_before_signature,
                 o.deposit_scan_until_signature, o.deposit_scan_head_signature`,
    [environment]
  );
}

/** Advance only after checking the whole page. A failed read reuses the same cursor. */
export async function advanceDepositScans(
  db: DatabaseExecutor,
  pages: readonly { id: string; lease: string; before: string | null; head: string | null }[]
) {
  if (!pages.length) return;
  await db.execute(
    `UPDATE operations o SET
       deposit_scan_before_signature = page.before,
       deposit_scan_head_signature = CASE WHEN page.before IS NOT NULL THEN page.head END,
       deposit_scan_until_signature = CASE WHEN page.before IS NULL THEN page.head ELSE o.deposit_scan_until_signature END,
       deposit_scan_at = CASE WHEN page.before IS NULL THEN o.deposit_scan_at
                              ELSE now() + interval '1 minute' END
     FROM jsonb_to_recordset(?::jsonb) AS page(id text, lease timestamptz, before text, head text)
     WHERE o.id = page.id AND o.status = 'prepared' AND o.deposit_scan_at = page.lease`,
    [JSON.stringify(pages)]
  );
}

import type { SdpEnvironment } from "@sdp/types/api-keys";
import {
  EARN_DEPOSIT_RECEIPT_STATUSES,
  EARN_DEPOSIT_SCAN_TRANSITIONS,
  type EarnDepositScanStatus,
} from "@sdp/types/earn";
import { PROJECT_STATUSES_THAT_MAY_AUTHENTICATE } from "@sdp/types/projects";
import { EARN_ATOMIC_DEPOSIT_PROVIDERS } from "@sdp/types/provider-access";
import type { DatabaseExecutor } from "@/db/client";
import { sqlLiteralList } from "@/db/postgres-utils";
import { pendingDepositIntervalSql } from "./earn-customer-routes.repository";
import { earnOrganizationIdsSql } from "./earn-organizations";

const due = "COALESCE(o.deposit_scan_at, sdp_try_parse_timestamp(o.created_at))";

const ownerDepositJoin = `JOIN earn_wallet_transactions b
           ON o.build_ref ->> 'kind' = 'earn.strategy_transaction'
          AND b.id = o.build_ref ->> 'id' AND b.organization_id = o.organization_id
          AND b.project_id = o.project_id AND b.environment = o.environment
          AND b.owner_address = o.source ->> 'ownerAddress'
          AND b.strategy_id = o.intent ->> 'strategyId'`;
const preparedOwnerDeposit = `o.kind = 'earn.deposit' AND o.status = 'prepared'
          AND o.next_action ->> 'type' = 'sign_transaction'
          AND o.deposit_scan_status <> 'completed'
          AND (o.deposit_scan_at IS NOT NULL OR sdp_try_parse_timestamp(o.created_at) >= now() - interval '24 hours')
          AND b.status = 'active' AND b.direction = 'deposit' AND b.movement_id IS NULL
          AND b.custody_wallet_id IS NULL AND b.fee_mode <> 'sponsored'
          AND b.provider IN (${sqlLiteralList(EARN_ATOMIC_DEPOSIT_PROVIDERS)})`;

/** Only a matched signature can hold a balance with unchanged shares. */
export const PENDING_OWNER_DEPOSIT_POSITIONS = `
  SELECT p.id
    FROM earn_positions p
    JOIN operations o ON o.organization_id = p.organization_id AND o.project_id = p.project_id
          AND o.environment = p.environment AND o.source ->> 'ownerAddress' = p.owner_address
    ${ownerDepositJoin}
   WHERE p.organization_id = ? AND p.environment = ? AND p.id = ANY(?::text[])
     AND b.provider = p.provider AND b.vault_address = p.vault_address
     AND b.token_mint = p.token_mint AND b.share_mint = p.share_mint
     AND ${preparedOwnerDeposit}
     AND o.deposit_scan_status IN (${sqlLiteralList(EARN_DEPOSIT_RECEIPT_STATUSES)})`;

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
  deadline_epoch: number;
  lease: string;
  deposit_scan_before_signature: string | null;
  deposit_scan_until_signature: string | null;
  deposit_scan_head_signature: string | null;
  deposit_scan_candidate_signature: string | null;
  deposit_scan_candidate_slot: string | null;
  deposit_scan_status: EarnDepositScanStatus;
}

/**
 * The customer watch can retire when a position opens. Keep looking for
 * other preparations independently, without ever scheduling execution.
 * Start within 24 hours. Finish scheduled work even after a worker outage.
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
         ${ownerDepositJoin}
         JOIN projects p ON p.id = o.project_id AND p.organization_id = o.organization_id
                        AND p.environment = o.environment
        WHERE o.environment = ? AND ${preparedOwnerDeposit}
          AND ${due} <= now()
          AND (o.claim_until IS NULL OR o.claim_until <= now())
          AND p.status IN (${sqlLiteralList(PROJECT_STATUSES_THAT_MAY_AUTHENTICATE)})
          AND o.organization_id IN (${earnOrganizationIdsSql(previewOnly)})
          AND NOT EXISTS (SELECT 1 FROM operation_attempts a WHERE a.operation_id = o.id
                           AND a.execution_requested_at IS NOT NULL)
        ORDER BY ${due}, o.id LIMIT 64 FOR UPDATE OF o SKIP LOCKED
     )
     UPDATE operations o SET
       deposit_scan_at = now() + ${pendingDepositIntervalSql("c.prepared")},
       -- Finish any older page chain before the last pass from the head.
       deposit_scan_status = CASE
         WHEN o.deposit_scan_status = 'ready' AND c.prepared + interval '24 hours' <= now()
           THEN '${EARN_DEPOSIT_SCAN_TRANSITIONS.ready.deadline}'
         ELSE o.deposit_scan_status END
       FROM candidates c WHERE o.id = c.id
       RETURNING o.id, o.organization_id, o.project_id, o.environment, o.action_id,
                 o.action_version, c.build_id, c.owner_address,
                 extract(epoch FROM c.prepared)::double precision AS prepared_epoch,
                 extract(epoch FROM c.prepared + interval '24 hours')::double precision AS deadline_epoch,
                 o.deposit_scan_at::text AS lease, o.deposit_scan_before_signature,
                 o.deposit_scan_until_signature, o.deposit_scan_head_signature,
                 o.deposit_scan_candidate_signature, o.deposit_scan_candidate_slot::text,
                 o.deposit_scan_status`,
    [environment]
  );
}

/** Pin the exact candidate before the receipt RPC. Retries need no history read. */
export async function pinDepositCandidate(
  db: DatabaseExecutor,
  scan: DepositScan,
  head: string,
  status: (typeof EARN_DEPOSIT_RECEIPT_STATUSES)[number],
  entry: { signature: string; slot: bigint }
) {
  return db.execute(
    `UPDATE operations SET deposit_scan_status = ?, deposit_scan_candidate_signature = ?,
            deposit_scan_candidate_slot = ?, deposit_scan_head_signature = ?
      WHERE id = ? AND organization_id = ? AND project_id = ? AND environment = ?
        AND deposit_scan_at = ? AND status = 'prepared' AND action_id = ? AND deposit_scan_status = ?`,
    [
      status,
      entry.signature,
      entry.slot.toString(),
      head,
      scan.id,
      scan.organization_id,
      scan.project_id,
      scan.environment,
      scan.lease,
      scan.action_id,
      scan.deposit_scan_status,
    ]
  );
}

/** Only exhausted final passes retire. A ruled-out candidate resumes just behind it. */
export async function advanceDepositScans(
  db: DatabaseExecutor,
  pages: readonly {
    id: string;
    lease: string;
    status: EarnDepositScanStatus;
    before: string | null;
    head: string | null;
  }[]
) {
  if (!pages.length) return;
  await db.execute(
    `UPDATE operations o SET
       deposit_scan_candidate_signature = NULL,
       deposit_scan_candidate_slot = NULL,
       deposit_scan_status = page.status,
       deposit_scan_before_signature = page.before,
       deposit_scan_head_signature = CASE WHEN page.before IS NOT NULL THEN page.head END,
       deposit_scan_until_signature = CASE WHEN page.before IS NULL THEN page.head ELSE o.deposit_scan_until_signature END,
       deposit_scan_at = CASE WHEN page.before IS NULL THEN o.deposit_scan_at
                              ELSE now() + interval '1 minute' END
     FROM jsonb_to_recordset(?::jsonb) AS page(id text, lease timestamptz, status text, before text, head text)
     WHERE o.id = page.id AND o.status = 'prepared' AND o.deposit_scan_at = page.lease`,
    [JSON.stringify(pages)]
  );
}

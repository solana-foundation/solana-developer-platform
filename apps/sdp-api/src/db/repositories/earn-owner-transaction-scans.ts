import type { SdpEnvironment } from "@sdp/types/api-keys";
import {
  type EARN_OWNER_RECEIPT_STATUSES,
  EARN_OWNER_SCAN_TERMINAL_STATUSES,
  EARN_OWNER_SCAN_TRANSITIONS,
  EARN_OWNER_UNRECORDED_STATUSES,
  EARN_OWNER_WITHHOLDING_STATUSES,
  type EarnOwnerTransactionScanStatus,
} from "@sdp/types/earn";
import { EARN_WITHDRAWAL_ROUTE_BY_ID } from "@sdp/types/earn-withdrawal-routes";
import { PROJECT_STATUSES_THAT_MAY_AUTHENTICATE } from "@sdp/types/projects";
import { EARN_ATOMIC_DEPOSIT_PROVIDERS } from "@sdp/types/provider-access";
import type { DatabaseExecutor } from "@/db/client";
import { sqlLiteralList } from "@/db/postgres-utils";
import { pendingDepositIntervalSql } from "./earn-customer-routes.repository";
import { earnOrganizationIdsSql } from "./earn-organizations";

const due = "COALESCE(o.owner_scan_at, sdp_try_parse_timestamp(o.created_at))";
const preparedAt = `sdp_try_parse_timestamp(
  CASE WHEN o.kind = 'earn.deposit' THEN o.created_at ELSE b.created_at END)`;

const ownerTransactionJoin = `JOIN earn_wallet_transactions b
           ON o.build_ref ->> 'kind' = 'earn.strategy_transaction'
          AND b.id = o.build_ref ->> 'id' AND b.organization_id = o.organization_id
          AND b.project_id = o.project_id AND b.environment = o.environment
          AND b.owner_address = o.source ->> 'ownerAddress'`;
/** An owner build still open to observation, however far its scan has got. */
const preparedOwnerBuild = `(
            o.kind = 'earn.deposit' OR (o.kind = 'earn.withdraw'
                AND o.terms ->> 'selectedOptionId' = '${EARN_WITHDRAWAL_ROUTE_BY_ID.direct.id}')
          ) AND o.status = 'prepared'
          AND o.next_action ->> 'type' = 'sign_transaction'
          AND (o.owner_scan_at IS NOT NULL OR ${preparedAt} >= now() - interval '24 hours')
          AND b.status = 'active' AND b.movement_id IS NULL
          AND b.custody_wallet_id IS NULL AND b.fee_mode <> 'sponsored'
          AND (
            (o.kind = 'earn.deposit' AND b.direction = 'deposit'
             AND b.strategy_id = o.intent ->> 'strategyId'
             AND b.provider IN (${sqlLiteralList(EARN_ATOMIC_DEPOSIT_PROVIDERS)}))
            OR (o.kind = 'earn.withdraw' AND b.direction = 'withdrawal')
          )`;
/**
 * A scan that can still run. Written as the due index predicate (0315) writes it,
 * `<> 'completed' AND <> 'held'`, so the planner can use that partial index.
 */
const preparedOwnerTransaction = `${preparedOwnerBuild}
          AND ${EARN_OWNER_SCAN_TERMINAL_STATUSES.map((status) => `o.owner_scan_status <> '${status}'`).join(" AND ")}`;
/** An accepted submit hands the operation to the execution worker. */
const unsubmitted = `NOT EXISTS (SELECT 1 FROM operation_attempts a WHERE a.operation_id = o.id
                           AND a.execution_requested_at IS NOT NULL)`;

/** The holdings CTE includes both claims on a wallet. A prepared build blocks
 * inference of an outside transfer. A matched or held receipt also withholds
 * earnings when the live shares are unchanged. */
export const PENDING_OWNER_TRANSACTION_POSITIONS = `
  SELECT p.id, o.owner_scan_status IN (${sqlLiteralList(EARN_OWNER_WITHHOLDING_STATUSES)}) AS matched
    FROM earn_positions p
    JOIN operations o ON o.organization_id = p.organization_id AND o.project_id = p.project_id
          AND o.environment = p.environment AND o.source ->> 'ownerAddress' = p.owner_address
    ${ownerTransactionJoin}
   WHERE p.organization_id = ? AND p.environment = ? AND p.id IN (SELECT id FROM holdings)
     AND b.provider = p.provider AND b.vault_address = p.vault_address
     AND b.token_mint = p.token_mint AND b.share_mint = p.share_mint
     AND (b.direction = 'deposit' OR b.position_id IS NULL OR b.position_id = p.id)
     AND ${preparedOwnerBuild}
     AND o.owner_scan_status IN (${sqlLiteralList(EARN_OWNER_UNRECORDED_STATUSES)})`;

/** One admitted operation per signed message, even for repeat deposits into one vault. */
export interface OwnerTransactionScan {
  id: string;
  organization_id: string;
  project_id: string;
  environment: SdpEnvironment;
  action_id: string;
  action_version: number;
  build_id: string;
  direction: "deposit" | "withdrawal";
  owner_address: string;
  prepared_epoch: number;
  deadline_epoch: number;
  lease: string;
  owner_scan_before_signature: string | null;
  owner_scan_until_signature: string | null;
  owner_scan_head_signature: string | null;
  owner_scan_head_slot: string | null;
  owner_scan_until_slot: string | null;
  owner_scan_candidate_signature: string | null;
  owner_scan_candidate_slot: string | null;
  owner_scan_status: EarnOwnerTransactionScanStatus;
}

/**
 * The customer watch can retire when a position opens. Keep looking for
 * other preparations independently, without ever scheduling execution.
 * Start within 24 hours. Finish scheduled work even after a worker outage.
 */
export function claimOwnerTransactionScans(
  db: DatabaseExecutor,
  environment: SdpEnvironment,
  previewOnly: boolean
) {
  return db.queryMany<OwnerTransactionScan>(
    `WITH candidates AS (
       SELECT o.id, o.owner_scan_status, b.id AS build_id, b.owner_address, b.direction,
              ${preparedAt} AS prepared
         FROM operations o
         ${ownerTransactionJoin}
         JOIN projects p ON p.id = o.project_id AND p.organization_id = o.organization_id
                        AND p.environment = o.environment
        WHERE o.environment = ? AND ${preparedOwnerTransaction}
          AND ${due} <= now()
          AND (o.claim_until IS NULL OR o.claim_until <= now())
          AND p.status IN (${sqlLiteralList(PROJECT_STATUSES_THAT_MAY_AUTHENTICATE)})
          AND o.organization_id IN (${earnOrganizationIdsSql(previewOnly)})
          AND ${unsubmitted}
        ORDER BY ${due}, o.id LIMIT 64 FOR UPDATE OF o SKIP LOCKED
     )
     UPDATE operations o SET
       owner_scan_at = now() + ${pendingDepositIntervalSql("c.prepared")},
       -- Finish any older page chain before the last pass from the head.
       owner_scan_status = CASE
         WHEN o.owner_scan_status = 'ready' AND c.prepared + interval '24 hours' <= now()
           THEN '${EARN_OWNER_SCAN_TRANSITIONS.ready.deadline}'
         ELSE o.owner_scan_status END
       FROM candidates c WHERE o.id = c.id AND o.owner_scan_status = c.owner_scan_status
       RETURNING o.id, o.organization_id, o.project_id, o.environment, o.action_id,
                 o.action_version, c.build_id, c.owner_address, c.direction,
                 extract(epoch FROM c.prepared)::double precision AS prepared_epoch,
                 extract(epoch FROM c.prepared + interval '24 hours')::double precision AS deadline_epoch,
                 o.owner_scan_at::text AS lease, o.owner_scan_before_signature,
                 o.owner_scan_until_signature, o.owner_scan_head_signature,
                 o.owner_scan_head_slot::text, o.owner_scan_until_slot::text,
                 o.owner_scan_candidate_signature, o.owner_scan_candidate_slot::text,
                 o.owner_scan_status`,
    [environment]
  );
}

/** A pass's newest signature. Its slot is unknown when the previous image read it. */
export interface OwnerScanHead {
  signature: string;
  slot: string | null;
}

/** Pin the exact candidate before the receipt RPC. Retries need no history read. */
export async function pinOwnerCandidate(
  db: DatabaseExecutor,
  scan: OwnerTransactionScan,
  head: OwnerScanHead,
  status: (typeof EARN_OWNER_RECEIPT_STATUSES)[number],
  entry: { signature: string; slot: bigint }
) {
  return db.execute(
    `UPDATE operations SET owner_scan_status = ?, owner_scan_candidate_signature = ?,
            owner_scan_candidate_slot = ?, owner_scan_head_signature = ?,
            owner_scan_head_slot = ?
      WHERE id = ? AND organization_id = ? AND project_id = ? AND environment = ?
        AND owner_scan_at = ? AND status = 'prepared' AND action_id = ?
        AND owner_scan_status = ?`,
    [
      status,
      entry.signature,
      entry.slot.toString(),
      head.signature,
      head.slot,
      scan.id,
      scan.organization_id,
      scan.project_id,
      scan.environment,
      scan.lease,
      scan.action_id,
      scan.owner_scan_status,
    ]
  );
}

/** Re-reading a finalized receipt cannot change it. Stop the scan, keeping the candidate. */
export function holdOwnerCandidate(
  db: DatabaseExecutor,
  scan: OwnerTransactionScan,
  status: (typeof EARN_OWNER_RECEIPT_STATUSES)[number],
  candidate: string
) {
  return db.execute(
    `UPDATE operations SET owner_scan_status = ?
      WHERE id = ? AND organization_id = ? AND project_id = ? AND environment = ?
        AND owner_scan_at = ? AND status = 'prepared' AND action_id = ?
        AND owner_scan_status = ? AND owner_scan_candidate_signature = ?`,
    [
      EARN_OWNER_SCAN_TRANSITIONS[status].contradicted,
      scan.id,
      scan.organization_id,
      scan.project_id,
      scan.environment,
      scan.lease,
      scan.action_id,
      status,
      candidate,
    ]
  );
}

/** Only exhausted final passes retire. A ruled-out candidate resumes just behind it. */
export async function advanceOwnerTransactionScans(
  db: DatabaseExecutor,
  pages: readonly {
    id: string;
    actionId: string;
    lease: string;
    fromStatus: EarnOwnerTransactionScanStatus;
    status: EarnOwnerTransactionScanStatus;
    before: string | null;
    head: string | null;
    headSlot: string | null;
  }[]
) {
  if (!pages.length) return;
  await db.execute(
    `UPDATE operations o SET
       owner_scan_candidate_signature = NULL,
       owner_scan_candidate_slot = NULL,
       owner_scan_status = page.status,
       owner_scan_before_signature = page.before,
       owner_scan_head_signature = CASE WHEN page.before IS NOT NULL THEN page.head END,
       owner_scan_head_slot = CASE WHEN page.before IS NOT NULL THEN page."headSlot" END,
       owner_scan_until_signature = CASE WHEN page.before IS NULL THEN page.head ELSE o.owner_scan_until_signature END,
       -- A full pass searched through its head. GREATEST skips an unknown slot.
       owner_scan_until_slot = CASE WHEN page.before IS NULL
         THEN GREATEST(o.owner_scan_until_slot, page."headSlot") ELSE o.owner_scan_until_slot END,
       owner_scan_at = CASE WHEN page.before IS NULL THEN o.owner_scan_at
                              ELSE now() + interval '1 minute' END
     FROM jsonb_to_recordset(?::jsonb) AS page(id text, "actionId" text, lease timestamptz, "fromStatus" text, status text, before text, head text, "headSlot" bigint)
     WHERE o.id = page.id AND o.status = 'prepared' AND o.owner_scan_at = page.lease
       AND o.action_id = page."actionId" AND o.owner_scan_status = page."fromStatus"`,
    [JSON.stringify(pages)]
  );
}

/**
 * A withdrawal prepared from discovered shares can spend a deposit whose scan
 * has not recorded it yet. Recorded first, it would import the holding with an
 * unknown cost basis. It waits while a deposit prepared before it, on the same
 * owner and vault, is unrecorded and its scan has not searched through the
 * withdrawal's landing slot: a deposit it spent landed first. Only scans that
 * can still run count, so an abandoned preparation holds it only until that
 * scan's next full pass, never for the 24-hour window.
 */
export async function waitsForEarlierDeposit(
  db: DatabaseExecutor,
  withdrawal: OwnerTransactionScan,
  build: { provider: string; vault_address: string; created_at: string },
  landedSlot: bigint
) {
  const blocking = await db.queryOne(
    `SELECT 1 FROM operations o
       ${ownerTransactionJoin}
      WHERE o.organization_id = ? AND o.project_id = ? AND o.environment = ?
        AND o.kind = 'earn.deposit' AND ${preparedOwnerTransaction} AND ${unsubmitted}
        AND b.owner_address = ? AND b.provider = ? AND b.vault_address = ?
        AND ${preparedAt} < sdp_try_parse_timestamp(?)
        AND (o.owner_scan_until_slot IS NULL OR o.owner_scan_until_slot < ?)
      LIMIT 1`,
    [
      withdrawal.organization_id,
      withdrawal.project_id,
      withdrawal.environment,
      withdrawal.owner_address,
      build.provider,
      build.vault_address,
      build.created_at,
      landedSlot.toString(),
    ]
  );
  return blocking !== null;
}

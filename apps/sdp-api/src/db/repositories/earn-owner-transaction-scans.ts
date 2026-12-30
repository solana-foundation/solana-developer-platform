import type { SdpEnvironment } from "@sdp/types/api-keys";
import {
  EARN_OWNER_RECEIPT_STATUSES,
  EARN_OWNER_SCAN_TERMINAL_STATUSES,
  EARN_OWNER_SCAN_TRANSITIONS,
  EARN_OWNER_UNRECORDED_STATUSES,
  EARN_OWNER_WITHHOLDING_STATUSES,
  type EarnOwnerTransactionScanStatus,
} from "@sdp/types/earn";
import { EARN_WITHDRAWAL_ROUTE_BY_ID } from "@sdp/types/earn-withdrawal-routes";
import { TERMINAL_OPERATION_STATUSES } from "@sdp/types/operations";
import { PROJECT_STATUSES_THAT_MAY_AUTHENTICATE } from "@sdp/types/projects";
import { EARN_ATOMIC_DEPOSIT_PROVIDERS } from "@sdp/types/provider-access";
import type { DatabaseExecutor } from "@/db/client";
import { rowByIdSql, sqlLiteralList } from "@/db/postgres-utils";
import { pendingDepositIntervalSql } from "./earn-customer-routes.repository";
import { earnOrganizationIdsSql } from "./earn-organizations";

const due = "COALESCE(o.owner_scan_at, sdp_try_parse_timestamp(o.created_at))";
const preparedAt = `sdp_try_parse_timestamp(
  CASE WHEN o.kind = 'earn.deposit' THEN o.created_at ELSE b.created_at END)`;

/**
 * The build an owner reviewed. The join repeats the build id because a claim checks it again when it
 * locks the operation: a review replaced meanwhile is skipped, not paired with its old build.
 */
const ownerTransactionJoin = `JOIN ${rowByIdSql("earn_wallet_transactions", "o.build_ref ->> 'id'")} b
           ON o.build_ref ->> 'kind' = 'earn.strategy_transaction'
          AND b.id = o.build_ref ->> 'id' AND b.organization_id = o.organization_id
          AND b.project_id = o.project_id AND b.environment = o.environment
          AND b.owner_address = o.source ->> 'ownerAddress'`;
const unconsumedOwnerBuild = `b.status = 'active' AND b.movement_id IS NULL
          AND b.custody_wallet_id IS NULL AND b.fee_mode <> 'sponsored'`;
/** Acceptance commits before the operation transitions to queued. */
const executionRequested = `EXISTS (SELECT 1 FROM operation_attempts a WHERE a.operation_id = o.id
                           AND a.execution_requested_at IS NOT NULL)`;

/** An owner build still open to observation, however far its scan has got. */
const preparedOwnerBuild = `(
            o.kind = 'earn.deposit' OR (o.kind = 'earn.withdraw'
                AND o.terms ->> 'selectedOptionId' = '${EARN_WITHDRAWAL_ROUTE_BY_ID.direct.id}')
          ) AND o.status = 'prepared'
          AND o.next_action ->> 'type' = 'sign_transaction'
          AND (o.owner_scan_at IS NOT NULL OR ${preparedAt} >= now() - interval '24 hours')
          AND ${unconsumedOwnerBuild}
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

/** The holdings CTE includes both claims on a wallet. A prepared build blocks
 * inference of an outside transfer. A matched or held receipt also withholds
 * earnings when the live shares are unchanged. */
export const PENDING_OWNER_TRANSACTION_POSITIONS = `
  -- Read each project once, then match holdings on plain columns. Joining holdings straight
  -- to operations compares every holding with every review of the project.
  WITH builds AS MATERIALIZED (
    SELECT b.organization_id, b.project_id, b.environment, b.owner_address, b.provider,
           b.vault_address, b.token_mint, b.share_mint, b.direction, b.position_id,
           o.owner_scan_status IN (${sqlLiteralList(EARN_OWNER_WITHHOLDING_STATUSES)}) AS matched
      FROM operations o
      ${ownerTransactionJoin}
     WHERE o.organization_id = ? AND o.environment = ?
       AND o.project_id = ANY(ARRAY(
         SELECT project_id FROM earn_positions
          WHERE id IN (SELECT id FROM holdings) AND owner_address IS NOT NULL))
       AND ${preparedOwnerBuild}
       AND o.owner_scan_status IN (${sqlLiteralList(EARN_OWNER_UNRECORDED_STATUSES)})
  )
  SELECT p.id, b.matched
    FROM builds b
    JOIN earn_positions p ON p.organization_id = b.organization_id AND p.project_id = b.project_id
     AND p.environment = b.environment AND p.owner_address = b.owner_address
     AND p.provider = b.provider AND p.vault_address = b.vault_address
     AND p.token_mint = b.token_mint AND p.share_mint = b.share_mint
   WHERE p.id IN (SELECT id FROM holdings)
     AND (b.direction = 'deposit' OR b.position_id IS NULL OR b.position_id = p.id)`;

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
  wait_seconds: number | null;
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
          AND NOT ${executionRequested}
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
                 -- An older worker can advance either signature on its own.
                 -- Resume from the last full pass that also recorded its slot.
                 o.owner_scan_until_slot_signature AS owner_scan_until_signature,
                 o.owner_scan_head_signature,
                 CASE WHEN o.owner_scan_head_slot_signature = o.owner_scan_head_signature
                      THEN o.owner_scan_head_slot::text END AS owner_scan_head_slot,
                 o.owner_scan_until_slot::text,
                 o.owner_scan_candidate_signature, o.owner_scan_candidate_slot::text,
                 o.owner_scan_status,
                 floor(extract(epoch FROM now() - o.owner_scan_waiting_since))::int AS wait_seconds`,
    [environment]
  );
}

/** The newest signature and slot in a scan pass. */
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
            owner_scan_head_slot = ?, owner_scan_head_slot_signature = ?
      WHERE id = ? AND organization_id = ? AND project_id = ? AND environment = ?
        AND owner_scan_at = ? AND status = 'prepared' AND action_id = ?
        AND owner_scan_status = ?`,
    [
      status,
      entry.signature,
      entry.slot.toString(),
      head.signature,
      head.slot,
      head.slot === null ? null : head.signature,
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
  // Only a completed pass with a known head can advance the pair.
  const advancesSlot = `page.before IS NULL AND page."headSlot" IS NOT NULL
       AND (o.owner_scan_until_slot IS NULL OR page."headSlot" >= o.owner_scan_until_slot)`;
  await db.execute(
    `UPDATE operations o SET
       owner_scan_candidate_signature = NULL,
       owner_scan_candidate_slot = NULL,
       owner_scan_status = page.status,
       owner_scan_before_signature = page.before,
       owner_scan_head_signature = CASE WHEN page.before IS NOT NULL THEN page.head END,
       owner_scan_head_slot = CASE WHEN page.before IS NOT NULL THEN page."headSlot" END,
       owner_scan_head_slot_signature = CASE
         WHEN page.before IS NOT NULL AND page."headSlot" IS NOT NULL THEN page.head END,
       owner_scan_until_signature = CASE WHEN page.before IS NULL THEN page.head ELSE o.owner_scan_until_signature END,
       owner_scan_until_slot = CASE WHEN ${advancesSlot}
         THEN page."headSlot" ELSE o.owner_scan_until_slot END,
       owner_scan_until_slot_signature = CASE WHEN ${advancesSlot}
         THEN page.head ELSE o.owner_scan_until_slot_signature END,
       owner_scan_at = CASE WHEN page.before IS NULL THEN o.owner_scan_at
                              ELSE now() + interval '1 minute' END
     FROM jsonb_to_recordset(?::jsonb) AS page(id text, "actionId" text, lease timestamptz, "fromStatus" text, status text, before text, head text, "headSlot" bigint)
     WHERE o.id = page.id AND o.status = 'prepared' AND o.owner_scan_at = page.lease
       AND o.action_id = page."actionId" AND o.owner_scan_status = page."fromStatus"`,
    [JSON.stringify(pages)]
  );
}

/**
 * A withdrawal prepared from discovered shares can spend a deposit SDP has not
 * recorded yet. Recorded first, it would import the holding with an unknown
 * cost basis. It waits while a deposit prepared before it, on the same owner
 * and vault, is unrecorded and its scan has not searched through the
 * withdrawal's landing slot: a deposit it spent landed first. An abandoned
 * preparation holds it only until that scan's next full pass, never for the
 * 24-hour window. A submitted deposit is no longer scanned, so it holds the
 * withdrawal until the worker records or fails it.
 */
export async function waitsForEarlierDeposit(
  db: DatabaseExecutor,
  withdrawal: OwnerTransactionScan,
  landedSlot: bigint
) {
  const blocking = await db.queryOne(
    `SELECT 1 FROM earn_wallet_transactions landed
       JOIN operations o ON o.organization_id = landed.organization_id
        AND o.project_id = landed.project_id AND o.environment = landed.environment
       ${ownerTransactionJoin}
      WHERE landed.id = ? AND landed.organization_id = ? AND landed.project_id = ?
        AND landed.environment = ?
        AND o.kind = 'earn.deposit' AND o.status NOT IN (${sqlLiteralList(TERMINAL_OPERATION_STATUSES)})
        AND b.owner_address = landed.owner_address AND b.provider = landed.provider
        AND b.vault_address = landed.vault_address
        AND ${preparedAt} < sdp_try_parse_timestamp(landed.created_at)
        AND ((${unconsumedOwnerBuild} AND ${executionRequested})
          OR (${preparedOwnerTransaction}
            AND (o.owner_scan_until_slot IS NULL OR o.owner_scan_until_slot < ?)))
      LIMIT 1`,
    [
      withdrawal.build_id,
      withdrawal.organization_id,
      withdrawal.project_id,
      withdrawal.environment,
      landedSlot.toString(),
    ]
  );
  const waiting = blocking !== null;
  // Only write when the wait starts or ends. Retries keep the original start.
  const wasWaiting = withdrawal.wait_seconds !== null;
  if (waiting !== wasWaiting) {
    await db.execute(
      `UPDATE operations SET owner_scan_waiting_since = CASE WHEN ? THEN now() END
        WHERE id = ? AND organization_id = ? AND project_id = ? AND environment = ?
          AND owner_scan_at = ? AND action_id = ? AND status = 'prepared'
          AND owner_scan_status IN (${sqlLiteralList(EARN_OWNER_RECEIPT_STATUSES)})`,
      [
        waiting,
        withdrawal.id,
        withdrawal.organization_id,
        withdrawal.project_id,
        withdrawal.environment,
        withdrawal.lease,
        withdrawal.action_id,
      ]
    );
  }
  return waiting;
}

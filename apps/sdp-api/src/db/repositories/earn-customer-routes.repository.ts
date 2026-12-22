import type { SdpEnvironment } from "@sdp/types/api-keys";
import {
  EARN_CUSTOMER_ROUTE_TRANSITIONS,
  EARN_OPEN_CUSTOMER_ROUTE_STATUSES,
} from "@sdp/types/earn";
import type { LegacyEarnMovement } from "@sdp/types/operations";
import { PROJECT_STATUSES_THAT_MAY_AUTHENTICATE } from "@sdp/types/projects";
import { EARN_PROVIDERS, type EarnProviderId } from "@sdp/types/provider-access";
import type { DatabaseExecutor } from "@/db/client";
import { sqlLiteralList } from "@/db/postgres-utils";
import type { EarnPositionRow } from "./earn-movements.repository";
import { earnOrganizationIdsSql } from "./earn-organizations";
import {
  EARN_VAULT_TITLE_SQL,
  earnTitleListReadSql,
  earnVaultTitleJoinSql,
} from "./earn-title-overrides";
import type { EarnWalletTransactionRow } from "./earn-wallet-transactions.repository";
import type { OperationRecord, OperationScope } from "./operations.repository";

/** Only an admitted owner deposit can start a watch. Discarded builds and
 * idempotent replays never reach this write. A watch grants no authority. */
export async function watchEarnCustomerRoute(tx: DatabaseExecutor, record: OperationRecord) {
  const { scope, source, operation } = record;
  if (
    operation.intent.kind !== "earn.deposit" ||
    !("ownerAddress" in source) ||
    operation.nextAction?.type !== "sign_transaction" ||
    operation.buildRef?.kind !== "earn.strategy_transaction"
  )
    return;
  await tx.execute(
    `INSERT INTO earn_customer_routes AS route
       (build_id, organization_id, project_id, environment, owner_address, strategy_id,
        provider, vault_address, token_mint, share_mint, last_valid_block_height)
     SELECT id, organization_id, project_id, environment, owner_address, strategy_id,
            provider, vault_address, token_mint, share_mint, last_valid_block_height
       FROM earn_wallet_transactions
      WHERE id = ? AND organization_id = ? AND project_id = ? AND environment = ?
        AND owner_address = ? AND custody_wallet_id IS NULL
        AND direction = 'deposit' AND strategy_id = ?
     ON CONFLICT (organization_id, project_id, environment, owner_address,
                  provider, vault_address, token_mint, share_mint)
     DO UPDATE SET build_id = EXCLUDED.build_id, strategy_id = EXCLUDED.strategy_id,
       last_valid_block_height = GREATEST(route.last_valid_block_height, EXCLUDED.last_valid_block_height),
       status = CASE WHEN route.status IN (${sqlLiteralList(EARN_CUSTOMER_ROUTE_TRANSITIONS.pending)})
                     THEN 'pending' ELSE route.status END,
       prepared_at = EXCLUDED.prepared_at, next_check_at = NULL`,
    [
      operation.buildRef.id,
      scope.organizationId,
      scope.projectId,
      scope.environment,
      source.ownerAddress,
      operation.intent.strategyId,
    ]
  );
}

type CustomerRoute = Pick<
  EarnWalletTransactionRow,
  "owner_address" | "vault_address" | "token_mint" | "share_mint"
>;

// ADR 0002: a holding can outlive its provider. Keep it in the dashboard
// as unavailable, but only claim providers this revision can dispatch.
export interface ActiveCustomerRoute extends CustomerRoute {
  provider: EarnWalletTransactionRow["provider"];
  strategy_id: string;
  prepared_at: string;
}

function ownerFilter(owners: readonly string[] | undefined) {
  return {
    sql: (column: string) => (owners ? `AND ${column} = ANY(?::text[])` : ""),
    binds: owners ? [owners] : [],
  };
}

export function listActiveCustomerRoutes(
  db: DatabaseExecutor,
  scope: OperationScope,
  owners?: readonly string[]
) {
  const filter = ownerFilter(owners);
  return db.queryMany<ActiveCustomerRoute>(
    `SELECT owner_address, strategy_id, provider, vault_address, token_mint, share_mint,
            sdp_format_timestamp(prepared_at) AS prepared_at
       FROM earn_customer_routes
      WHERE organization_id = ? AND project_id = ? AND environment = ? AND status = 'active'
        ${filter.sql("owner_address")}`,
    [scope.organizationId, scope.projectId, scope.environment, ...filter.binds]
  );
}

interface CustomerRouteClaim extends CustomerRoute {
  provider: EarnProviderId;
  build_id: string;
  last_valid_block_height: string;
  lease: string;
  close_on_zero: boolean;
}

/** Pending balance watches and receipt scans back off together. */
export function pendingDepositIntervalSql(prepared: "route.prepared_at" | "c.prepared") {
  return `CASE
    WHEN ${prepared} > now() - interval '5 minutes' THEN interval '1 minute'
    WHEN ${prepared} > now() - interval '1 hour' THEN interval '5 minutes'
    ELSE interval '15 minutes' END`;
}

/** New preparations first, then oldest due. A wallet can replace the prepared
 * blockhash, so give it 24 hours to fund. Shuffle just this batch so a slow
 * provider cannot keep the same owners at the back of the read deadline. */
export function claimCustomerRoutes(
  db: DatabaseExecutor,
  environment: SdpEnvironment,
  previewOnly: boolean
) {
  return db.queryMany<CustomerRouteClaim>(
    `WITH claimed AS (
       UPDATE earn_customer_routes AS route
          SET next_check_at = now() + CASE
                WHEN route.status = 'pending' THEN ${pendingDepositIntervalSql("route.prepared_at")}
                ELSE interval '15 minutes'
              END
        WHERE build_id IN (
          SELECT r.build_id FROM earn_customer_routes r
            JOIN projects p ON p.id = r.project_id AND p.organization_id = r.organization_id
                           AND p.environment = r.environment
           WHERE r.environment = ? AND (r.next_check_at IS NULL OR r.next_check_at <= now())
             AND r.status IN (${sqlLiteralList(EARN_OPEN_CUSTOMER_ROUTE_STATUSES)})
             AND r.provider IN (${sqlLiteralList(EARN_PROVIDERS)})
             AND p.status IN (${sqlLiteralList(PROJECT_STATUSES_THAT_MAY_AUTHENTICATE)})
             AND r.organization_id IN (${earnOrganizationIdsSql(previewOnly)})
           ORDER BY r.next_check_at NULLS FIRST, r.prepared_at, r.build_id
           LIMIT 128 FOR UPDATE OF r SKIP LOCKED
        )
        RETURNING route.build_id, route.owner_address, route.provider,
                  route.vault_address, route.token_mint, route.share_mint,
                  route.last_valid_block_height, route.next_check_at::text AS lease,
                  (route.status = 'active' OR route.prepared_at <= now() - interval '24 hours') AS close_on_zero
     ) SELECT * FROM claimed ORDER BY random()`,
    [environment]
  );
}

/** The same scoped holding must qualify for both cron handoff and Customers. */
export const CUSTOMER_ROUTE_MATCHES_POSITION_SQL = `r.organization_id = earn_positions.organization_id
          AND r.project_id = earn_positions.project_id AND r.environment = earn_positions.environment
          AND r.owner_address = earn_positions.owner_address AND r.provider = earn_positions.provider
          AND r.vault_address = earn_positions.vault_address AND r.token_mint = earn_positions.token_mint
          AND r.share_mint = earn_positions.share_mint`;

// A watch survives handoff as evidence of a preparation. Deposits in
// the ledger also qualify holdings opened before watches existed.
export const CUSTOMER_DEPOSIT_ROUTE_POSITION_SQL = `(EXISTS (SELECT 1 FROM earn_movements m
                         WHERE m.position_id = earn_positions.id AND m.direction = 'deposit')
                OR EXISTS (SELECT 1 FROM earn_customer_routes r
                            WHERE ${CUSTOMER_ROUTE_MATCHES_POSITION_SQL}))`;

/** Decide close_on_zero at claim time. A read started before the deadline
 * cannot close a pending watch just because it finished after the deadline. */
export async function reconcileCustomerRoutes(
  db: DatabaseExecutor,
  observations: readonly (Pick<CustomerRouteClaim, "build_id" | "lease" | "close_on_zero"> & {
    held: boolean;
    expired: boolean;
  })[]
) {
  if (!observations.length) return;
  await db.execute(
    `MERGE INTO earn_customer_routes r
     USING jsonb_to_recordset(?::jsonb)
       AS o(build_id text, lease timestamptz, close_on_zero boolean, held boolean, expired boolean)
        ON r.build_id = o.build_id AND r.next_check_at = o.lease
       AND r.status IN (${sqlLiteralList(EARN_CUSTOMER_ROUTE_TRANSITIONS.archived)})
     WHEN MATCHED AND o.expired AND ((o.close_on_zero AND NOT o.held) OR EXISTS (
       SELECT 1 FROM earn_positions
        WHERE ${CUSTOMER_ROUTE_MATCHES_POSITION_SQL}
          AND kind = 'vault_direct' AND activated_at IS NOT NULL AND closed_at IS NULL
          AND (NOT cost_basis_known OR EXISTS (
            SELECT 1 FROM earn_movements m WHERE m.position_id = earn_positions.id
              AND m.direction = 'deposit' AND m.status = 'finalized'
          ))
     )) THEN UPDATE SET status = 'archived',
       observed_holding = r.observed_holding OR r.status = 'active' OR o.held
     WHEN MATCHED AND o.held
       AND r.status IN (${sqlLiteralList(EARN_CUSTOMER_ROUTE_TRANSITIONS.active)})
       THEN UPDATE SET status = 'active', observed_holding = true`,
    [JSON.stringify(observations)]
  );
}

type HistoryRow = Pick<EarnPositionRow, "id" | "provider" | "cost_basis_known" | "closed_at"> & {
  tracked: boolean;
  has_deposit: boolean;
  owner_address: string;
  token_mint: string;
  vault_address: string;
  display_label: string;
};

type ActivityDates = {
  owner_address: string;
  first_activity: string | null;
  last_activity: string | null;
};

const OWNER_POSITION = `earn_positions.kind = 'vault_direct'
  AND earn_positions.custody_wallet_id IS NULL AND earn_positions.owner_address IS NOT NULL`;
const OWNER_DEPOSIT = `m.custody_wallet_id IS NULL AND m.owner_address IS NOT NULL
  AND m.direction = 'deposit' AND m.status = 'finalized'`;

/** A watch created before migration 0321 can have been retired by a withdrawal-only import.
 * The activated position proves that handoff even after exit. A watch that
 * simply expired, or an import with no matching watch, proves no deposit. */
const WATCH_EVIDENCE = `(r.observed_holding OR r.status = 'active'
  OR (earn_positions.activated_at IS NOT NULL AND NOT earn_positions.cost_basis_known))`;

export const CUSTOMER_HISTORY_POSITION_SQL = `${OWNER_POSITION}
  AND (EXISTS (SELECT 1 FROM earn_movements m
    WHERE m.position_id = earn_positions.id AND m.organization_id = earn_positions.organization_id
      AND m.project_id = earn_positions.project_id AND m.environment = earn_positions.environment
      AND m.owner_address = earn_positions.owner_address AND ${OWNER_DEPOSIT})
    OR EXISTS (SELECT 1 FROM earn_customer_routes r
      WHERE ${CUSTOMER_ROUTE_MATCHES_POSITION_SQL} AND ${WATCH_EVIDENCE}))`;

export const CUSTOMER_ROUTE_LABEL_SQL = {
  label: `COALESCE(${EARN_VAULT_TITLE_SQL}, b.label, r.vault_address)`,
  join: `LEFT JOIN earn_wallet_transactions b ON b.id = r.build_id
        AND b.organization_id = r.organization_id AND b.project_id = r.project_id
        AND b.environment = r.environment AND b.owner_address = r.owner_address
        ${earnVaultTitleJoinSql("r")}`,
};

export function customerHistoryRowsSql(
  scope: OperationScope,
  owners: readonly string[] | undefined
) {
  const tenant = [scope.organizationId, scope.projectId, scope.environment];
  const filter = ownerFilter(owners);
  const titles = earnTitleListReadSql("earn_positions");
  // One route per physical holding. Group settled deposits before joining so
  // re-entry never duplicates a position or its lifetime totals.
  return {
    sql: `WITH deposits AS (
        SELECT DISTINCT m.position_id, m.owner_address FROM earn_movements m
        WHERE m.organization_id = ? AND m.project_id = ? AND m.environment = ?
          ${filter.sql("m.owner_address")}
          AND ${OWNER_DEPOSIT}
      ), tracked AS (
        SELECT ${titles.columns}, deposits.position_id IS NOT NULL AS has_deposit
        FROM ${titles.from}
        LEFT JOIN deposits ON deposits.position_id = earn_positions.id
          AND deposits.owner_address = earn_positions.owner_address
        LEFT JOIN earn_customer_routes r ON ${CUSTOMER_ROUTE_MATCHES_POSITION_SQL}
        WHERE earn_positions.organization_id = ? AND earn_positions.project_id = ?
          AND earn_positions.environment = ? ${filter.sql("earn_positions.owner_address")}
          AND ${OWNER_POSITION}
          AND (deposits.position_id IS NOT NULL OR (r.build_id IS NOT NULL AND ${WATCH_EVIDENCE}))
      )
      SELECT id, provider, cost_basis_known, closed_at, owner_address, token_mint,
             vault_address, display_label, true AS tracked, has_deposit
      FROM tracked
      UNION ALL
      -- Every observed route with a matching owner position qualifies above.
      -- Probe the indexed position table, never rescan the tracked result per watch.
      SELECT r.build_id, r.provider, false, NULL, r.owner_address, r.token_mint,
             r.vault_address, ${CUSTOMER_ROUTE_LABEL_SQL.label}, false, false
      FROM earn_customer_routes r
      ${CUSTOMER_ROUTE_LABEL_SQL.join}
      WHERE r.organization_id = ? AND r.project_id = ? AND r.environment = ?
        ${filter.sql("r.owner_address")}
        AND (r.observed_holding OR r.status = 'active')
        AND NOT EXISTS (SELECT 1 FROM earn_positions
                         WHERE ${CUSTOMER_ROUTE_MATCHES_POSITION_SQL} AND ${OWNER_POSITION})`,
    binds: [...tenant, ...filter.binds, ...tenant, ...filter.binds, ...tenant, ...filter.binds],
  };
}

/** History includes closed positions and previously observed external balances. */
export async function listCustomerHistory(
  db: DatabaseExecutor,
  scope: OperationScope,
  owners?: readonly string[]
) {
  const tenant = [scope.organizationId, scope.projectId, scope.environment];
  const filter = ownerFilter(owners);
  const history = customerHistoryRowsSql(scope, owners);
  const [customers, dates] = await Promise.all([
    db.queryMany<HistoryRow>(`${history.sql}\n      ORDER BY id`, history.binds),
    db.queryMany<ActivityDates>(
      `WITH events AS (
        SELECT owner_address, sdp_try_parse_timestamp(created_at) AS instant
        FROM earn_movements WHERE organization_id = ? AND project_id = ? AND environment = ?
          AND owner_address IS NOT NULL AND custody_wallet_id IS NULL ${filter.sql("owner_address")}
        UNION ALL
        SELECT source ->> 'ownerAddress', sdp_try_parse_timestamp(created_at)
        FROM operations WHERE organization_id = ? AND project_id = ? AND environment = ?
          AND source ->> 'ownerAddress' IS NOT NULL AND source ->> 'walletId' IS NULL
          ${filter.sql("source ->> 'ownerAddress'")}
      )
      SELECT owner_address, sdp_format_timestamp(min(instant)) AS first_activity,
        sdp_format_timestamp(max(instant)) AS last_activity
      FROM events GROUP BY owner_address`,
      [...tenant, ...filter.binds, ...tenant, ...filter.binds]
    ),
  ]);
  // The planner can underestimate the owner count and scan all dates per
  // position. Index by owner once, including when several strategies share it.
  const byOwner = new Map(dates.map((row) => [row.owner_address, row]));
  return customers.map((row) => {
    const activity = byOwner.get(row.owner_address);
    return {
      ...row,
      first_activity: activity?.first_activity ?? null,
      last_activity: activity?.last_activity ?? null,
    };
  });
}

/** Only older movements without a direct or queued operation. Preserve the
 * same UTC millisecond keyset as /operations for a single chronological detail page. */
export function listLegacyCustomerMovements(
  db: DatabaseExecutor,
  scope: OperationScope,
  owner: string,
  limit: number,
  before: { createdAt: string; id: string } | null
) {
  return db.queryMany<LegacyEarnMovement>(
    `SELECT m.id,sdp_format_timestamp(sdp_parse_timestamp(m.created_at)) AS "createdAt",m.position_id AS "positionId",m.direction,m.status,
 p.token_mint AS mint, CASE WHEN m.status='finalized' THEN
   CASE WHEN m.direction='withdrawal' THEN m.token_amount_settled
     WHEN m.provider <> 'kamino' OR m.deposit_receipt_observed_at IS NOT NULL THEN m.amount_settled END END AS settled
 FROM earn_movements m
 LEFT JOIN earn_positions p ON p.id=m.position_id AND p.organization_id=m.organization_id
   AND p.project_id=m.project_id AND p.environment=m.environment AND p.owner_address=m.owner_address
 LEFT JOIN earn_vault_withdrawal_requests r ON r.id=m.withdrawal_request_id AND r.organization_id=m.organization_id
   AND r.project_id=m.project_id AND r.environment=m.environment
 WHERE m.organization_id=? AND m.project_id=? AND m.environment=? AND m.owner_address=?
   AND m.custody_wallet_id IS NULL AND m.execution_model='vault_direct'
   AND NOT EXISTS (SELECT 1 FROM operation_attempts a
     WHERE a.id IN (m.request_id,r.client_request_id) AND a.organization_id=m.organization_id
       AND a.project_id=m.project_id AND a.environment=m.environment)
   ${before ? "AND (date_trunc('milliseconds',sdp_parse_timestamp(m.created_at)),m.id) < (sdp_parse_timestamp(?),?)" : ""}
 ORDER BY date_trunc('milliseconds',sdp_parse_timestamp(m.created_at)) DESC,m.id DESC LIMIT ?`,
    [
      scope.organizationId,
      scope.projectId,
      scope.environment,
      owner,
      ...(before ? [before.createdAt, before.id] : []),
      limit,
    ]
  );
}

/** Address sources of the already-authorized page, including withdrawals without a result. */
export async function operationOwnerWallets(
  db: DatabaseExecutor,
  scope: OperationScope,
  ids: string[]
) {
  if (!ids.length) return {};
  const rows = await db.queryMany<{ id: string; address: string; external_id: string | null }>(
    `
   SELECT o.id, o.source ->> 'ownerAddress' AS address, ref.external_id
   FROM operations o LEFT JOIN earn_customer_references ref
     ON ref.status='active' AND ref.organization_id=o.organization_id AND ref.project_id=o.project_id
     AND ref.environment=o.environment AND ref.owner_address=o.source ->> 'ownerAddress'
   WHERE o.organization_id=? AND o.project_id=? AND o.environment=? AND o.id=ANY(?::text[])
     AND o.source ->> 'walletId' IS NULL AND o.source ->> 'ownerAddress' IS NOT NULL`,
    [scope.organizationId, scope.projectId, scope.environment, ids]
  );
  return Object.fromEntries(
    rows.map((row) => [row.id, { address: row.address, externalId: row.external_id ?? undefined }])
  );
}

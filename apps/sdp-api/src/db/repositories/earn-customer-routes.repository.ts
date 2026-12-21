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
import { earnTitleColumnsSql } from "./earn-title-overrides";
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

export function listActiveCustomerRoutes(db: DatabaseExecutor, scope: OperationScope) {
  return db.queryMany<ActiveCustomerRoute>(
    `SELECT owner_address, strategy_id, provider, vault_address, token_mint, share_mint,
            sdp_format_timestamp(prepared_at) AS prepared_at
       FROM earn_customer_routes
      WHERE organization_id = ? AND project_id = ? AND environment = ? AND status = 'active'`,
    [scope.organizationId, scope.projectId, scope.environment]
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
  owner_address: string;
  token_mint: string;
  vault_address: string;
  display_label: string;
  first_activity: string | null;
  last_activity: string | null;
};

/** History includes closed positions and previously observed external balances. */
export function listCustomerHistory(db: DatabaseExecutor, scope: OperationScope) {
  const tenant = [scope.organizationId, scope.projectId, scope.environment];
  // Match live Customers eligibility. A withdrawal-only import without
  // a deposit route can still have shares we never read on this surface.
  return db.queryMany<HistoryRow>(
    `
    WITH events AS (
      SELECT owner_address, position_id, (direction = 'deposit' AND status = 'finalized') AS funded, sdp_try_parse_timestamp(created_at) AS instant
      FROM earn_movements WHERE organization_id = ? AND project_id = ? AND environment = ?
        AND owner_address IS NOT NULL AND custody_wallet_id IS NULL
      UNION ALL
      SELECT source ->> 'ownerAddress', NULL, false, sdp_try_parse_timestamp(created_at)
      FROM operations WHERE organization_id = ? AND project_id = ? AND environment = ?
        AND source ->> 'ownerAddress' IS NOT NULL AND source ->> 'walletId' IS NULL
    ), dates AS (
      SELECT owner_address, sdp_format_timestamp(min(instant)) AS first_activity,
        sdp_format_timestamp(max(instant)) AS last_activity
      FROM events GROUP BY owner_address
    ), settled_positions AS (
    SELECT ${earnTitleColumnsSql("earn_positions")}
    FROM earn_positions
    WHERE organization_id = ? AND project_id = ? AND environment = ?
      AND kind = 'vault_direct' AND custody_wallet_id IS NULL
      AND (EXISTS (SELECT 1 FROM events e WHERE e.position_id = earn_positions.id
        AND e.owner_address = earn_positions.owner_address AND e.funded)
        OR EXISTS (SELECT 1 FROM earn_customer_routes r
          WHERE ${CUSTOMER_ROUTE_MATCHES_POSITION_SQL} AND (r.observed_holding OR r.status = 'active')))
    ), customers AS (
      SELECT id, provider, cost_basis_known, closed_at, owner_address, token_mint,
             vault_address, display_label, true AS tracked
      FROM settled_positions
      UNION ALL
      -- A watch may observe a deposit made outside SDP. Never infer an
      -- amount, basis or even a former holding from a preparation alone.
      SELECT r.build_id, r.provider, false, NULL, r.owner_address, r.token_mint,
             r.vault_address, COALESCE(b.label,r.vault_address), false
      FROM earn_customer_routes r
      LEFT JOIN earn_wallet_transactions b ON b.id = r.build_id
        AND b.organization_id = r.organization_id AND b.project_id = r.project_id
        AND b.environment = r.environment AND b.owner_address = r.owner_address
      WHERE r.organization_id = ? AND r.project_id = ? AND r.environment = ?
        AND (r.observed_holding OR r.status = 'active')
        AND NOT EXISTS (SELECT 1 FROM settled_positions earn_positions
                         WHERE ${CUSTOMER_ROUTE_MATCHES_POSITION_SQL})
    )
    SELECT customers.*, dates.first_activity, dates.last_activity
    FROM customers LEFT JOIN dates USING (owner_address)
    ORDER BY customers.id`,
    [...tenant, ...tenant, ...tenant, ...tenant]
  );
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

/** Only wallets with observed holdings or settled owner deposits can be labelled. */
export async function hasEarnCustomer(
  db: DatabaseExecutor,
  scope: OperationScope,
  address: string
) {
  const tenant = [scope.organizationId, scope.projectId, scope.environment, address];
  return Boolean(
    await db.queryOne(
      `SELECT 1 FROM earn_customer_routes
      WHERE organization_id=? AND project_id=? AND environment=? AND owner_address=?
        AND (observed_holding OR status='active')
    UNION ALL
    SELECT 1 FROM earn_positions p JOIN earn_movements m
      ON m.position_id=p.id AND m.organization_id=p.organization_id AND m.project_id=p.project_id
      AND m.environment=p.environment AND m.owner_address=p.owner_address
      WHERE p.organization_id=? AND p.project_id=? AND p.environment=? AND p.owner_address=?
        AND p.kind='vault_direct' AND p.custody_wallet_id IS NULL AND m.custody_wallet_id IS NULL
        AND m.direction='deposit' AND m.status='finalized' LIMIT 1`,
      [...tenant, ...tenant]
    )
  );
}

/** The same primary key serializes dashboard and deposit claims, including archived IDs. */
export async function claimCustomerReference(
  db: DatabaseExecutor,
  scope: OperationScope,
  input: { ownerAddress: string; reference: string }
) {
  return db.queryOne(
    `INSERT INTO earn_customer_references
      (organization_id, project_id, environment, owner_address, external_id)
      VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING owner_address`,
    [scope.organizationId, scope.projectId, scope.environment, input.ownerAddress, input.reference]
  );
}

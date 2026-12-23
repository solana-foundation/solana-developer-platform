import type { OPERATION_NETWORK_FEE_KIND } from "@sdp/types/operations";
import type { DatabaseExecutor } from "@/db/client";
import { appendStoredTimestampRange } from "@/db/postgres-utils";
import { CUSTOMER_HISTORY_POSITION_SQL } from "./earn-customer-routes.repository";
import { SETTLED_MOVEMENT_SQL } from "./earn-movements.repository";
import type { OperationScope } from "./operations.repository";

/** UTC days as YYYY-MM-DD, both included. A missing one leaves that side open. */
export interface CustomerPeriod {
  from?: string;
  to?: string;
}

export interface CustomerSettlementTotals {
  token_mint: string;
  deposits: string;
  withdrawals: string;
  unvalued_count: number;
}

/**
 * `actual`: read from the receipt. `quoted`: no receipt fee, but the review priced it. `unknown`:
 * neither. `undated`: a receipt fee with no block time, so no bounded period can claim it.
 */
export interface CustomerNetworkFeeTotals {
  basis: "actual" | "quoted" | "unknown" | "undated";
  /** Who paid. Null when the fee is unknown. */
  kind: (typeof OPERATION_NETWORK_FEE_KIND)[keyof typeof OPERATION_NETWORK_FEE_KIND] | null;
  sol: string | null;
  transaction_count: number;
}

/** The first and last instant of a period, the edges the Activity list gives a day. */
function periodInstants({ from, to }: CustomerPeriod) {
  return { from: from && `${from}T00:00:00.000Z`, to: to && `${to}T23:59:59.999Z` };
}

/** An unreadable settlement date fits no bounded period, but still counts while both sides are open. */
function settledWithin(period: CustomerPeriod) {
  const clauses = ["true"];
  const values: unknown[] = [];
  appendStoredTimestampRange("settled_at", periodInstants(period), clauses, values);
  return { sql: clauses.join(" AND "), values };
}

/**
 * Settled deposits and withdrawals of the positions Customers lists, by settlement date. It values
 * them as `aggregatePositionLedgers` does, so an open period equals the lifetime figures. Every
 * token a customer ever used gets a row, at zero when nothing settled in the period.
 */
export function sumCustomerSettlements(
  db: DatabaseExecutor,
  scope: OperationScope,
  period: CustomerPeriod
): Promise<CustomerSettlementTotals[]> {
  const { organizationId, projectId, environment } = scope;
  const settled = settledWithin(period);
  return db.queryMany<CustomerSettlementTotals>(
    `SELECT token_mint,
            COALESCE(SUM(ledger.deposits), 0)::text AS deposits,
            COALESCE(SUM(ledger.withdrawals), 0)::text AS withdrawals,
            COALESCE(SUM(ledger.unvalued_count), 0)::int AS unvalued_count
       FROM earn_positions
      -- LATERAL keeps this one index read per position. Row security hides row counts from the
      -- planner, and a plain join then compares every position with every movement.
      CROSS JOIN LATERAL (
        SELECT SUM(finalized_deposits) AS deposits, SUM(finalized_withdrawals) AS withdrawals,
               SUM(unvalued_deposit_count + unvalued_withdrawal_count) AS unvalued_count
          FROM (
            SELECT settled_at, ${SETTLED_MOVEMENT_SQL}
              FROM earn_movements
             WHERE position_id = earn_positions.id AND organization_id = ? AND environment = ?
               AND status = 'finalized'
            UNION ALL
            -- A queued payout the ledger holds no movement for.
            SELECT fulfilled_at, 0, 0, COALESCE(assets_paid, '0')::numeric, 1,
                   CASE WHEN assets_paid IS NULL THEN 1 ELSE 0 END
              FROM earn_vault_withdrawal_requests request
             WHERE position_id = earn_positions.id AND organization_id = ? AND environment = ?
               AND status = 'fulfilled'
               AND NOT EXISTS (SELECT 1 FROM earn_movements payout
                                WHERE payout.withdrawal_request_id = request.id)
          ) settlements
         WHERE ${settled.sql}
      ) ledger
      WHERE organization_id = ? AND project_id = ? AND environment = ?
        AND ${CUSTOMER_HISTORY_POSITION_SQL}
      GROUP BY token_mint ORDER BY token_mint`,
    [
      organizationId,
      environment,
      organizationId,
      environment,
      ...settled.values,
      organizationId,
      projectId,
      environment,
    ]
  );
}

/**
 * What the landed transactions of external wallets paid the network, by who paid and how SDP knows.
 * A landed transaction with no fee row falls back to its quote, dated by when SDP saw the outcome.
 * Only a receipt can establish `TRANSACTION_FAILED`. For a redemption release,
 * the operation records that error because the build only records success.
 */
export function sumCustomerNetworkFees(
  db: DatabaseExecutor,
  scope: OperationScope,
  period: CustomerPeriod
): Promise<CustomerNetworkFeeTotals[]> {
  const tenant = [scope.organizationId, scope.projectId, scope.environment];
  const { from = null, to = null } = periodInstants(period);
  const settled = settledWithin(period);
  return db.queryMany<CustomerNetworkFeeTotals>(
    `WITH current_actions AS NOT MATERIALIZED (
       -- Both the quote and a release failure belong to the current action only.
       SELECT attempt.id AS attempt_id, operation.terms, operation.status, operation.error,
              operation.resource_ref, operation.updated_at
         FROM operation_attempts attempt
         JOIN operations operation ON operation.id = attempt.operation_id
          AND operation.organization_id = attempt.organization_id
          AND operation.project_id = attempt.project_id AND operation.environment = attempt.environment
          AND operation.action_id = attempt.action_id AND operation.action_version = attempt.action_version
        WHERE attempt.organization_id = ? AND attempt.project_id = ? AND attempt.environment = ?
     ), fees AS (
       SELECT CASE WHEN landed_at IS NULL AND ? THEN 'undated' ELSE 'actual' END AS basis,
              'network_' || fee_mode AS kind, lamports * 0.000000001 AS sol
         FROM operation_attempt_network_fees
        WHERE organization_id = ? AND project_id = ? AND environment = ? AND status = 'active'
          AND owner_address IS NOT NULL
          AND (landed_at IS NULL OR (landed_at >= COALESCE(?::timestamptz, '-infinity')
                                     AND landed_at <= COALESCE(?::timestamptz, 'infinity')))
       UNION ALL
       SELECT CASE WHEN quote IS NULL THEN 'unknown' ELSE 'quoted' END, quote ->> 'kind',
              (quote ->> 'value')::numeric
         FROM (
           -- A provider order is final on chain before the provider settles it.
           SELECT request_id AS attempt_id,
                  COALESCE(chain_finalized_at, settled_at, updated_at) AS settled_at
             FROM earn_movements
            WHERE organization_id = ? AND project_id = ? AND environment = ?
              AND owner_address IS NOT NULL AND withdrawal_request_id IS NULL
              AND (status = 'finalized' OR chain_finalized_at IS NOT NULL
                   OR failure_code = 'TRANSACTION_FAILED')
           UNION ALL
           SELECT action.client_request_id, COALESCE(action.settled_at, action.updated_at)
             FROM earn_vault_withdrawal_request_actions action
             JOIN earn_vault_withdrawal_requests request
               ON request.id = action.withdrawal_request_id
              AND request.organization_id = action.organization_id
            WHERE action.organization_id = ? AND action.project_id = ? AND action.environment = ?
              AND (action.status = 'finalized' OR action.failure_code = 'TRANSACTION_FAILED')
              AND request.custody_wallet_id IS NULL
           UNION ALL
           SELECT consumed_attempt_id, release_finalized_at
             FROM earn_wallet_withdrawal_request_transactions
            WHERE organization_id = ? AND project_id = ? AND environment = ?
              AND custody_wallet_id IS NULL AND release_finalized_at IS NOT NULL
           UNION ALL
           SELECT release.consumed_attempt_id, failed.updated_at
             FROM earn_wallet_withdrawal_request_transactions release
             JOIN current_actions failed ON failed.attempt_id = release.consumed_attempt_id
              AND failed.resource_ref ->> 'kind' = 'earn.redemption_release'
              AND failed.resource_ref ->> 'id' = release.id
            WHERE release.organization_id = ? AND release.project_id = ? AND release.environment = ?
              AND release.custody_wallet_id IS NULL AND release.release_finalized_at IS NULL
              AND failed.status = 'failed' AND failed.error ->> 'code' = 'TRANSACTION_FAILED'
         ) landed
         -- Both lookups are unique. LIMIT keeps them keyed by attempt even
         -- when row security makes a full rescan look cheap to the planner.
         LEFT JOIN LATERAL (
           SELECT terms FROM current_actions
            WHERE attempt_id = landed.attempt_id
            LIMIT 1
         ) operation ON true
         LEFT JOIN LATERAL jsonb_path_query_first(
           operation.terms, '$.fees[*] ? (@.kind starts with "network_")') AS quote ON true
        WHERE ${settled.sql}
          AND (SELECT 1 FROM operation_attempt_network_fees fee
                WHERE fee.attempt_id = landed.attempt_id AND fee.status = 'active'
                LIMIT 1) IS NULL
     )
     SELECT basis, kind, trim_scale(SUM(sol))::text AS sol, COUNT(*)::int AS transaction_count
       FROM fees GROUP BY basis, kind`,
    [
      ...tenant,
      from !== null || to !== null,
      ...tenant,
      from,
      to,
      ...tenant,
      ...tenant,
      ...tenant,
      ...tenant,
      ...settled.values,
    ]
  );
}

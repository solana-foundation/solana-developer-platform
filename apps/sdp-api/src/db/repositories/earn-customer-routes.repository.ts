import type { SdpEnvironment } from "@sdp/types/api-keys";
import {
  EARN_CUSTOMER_ROUTE_TRANSITIONS,
  EARN_OPEN_CUSTOMER_ROUTE_STATUSES,
} from "@sdp/types/earn";
import { PROJECT_STATUSES_THAT_MAY_AUTHENTICATE } from "@sdp/types/projects";
import { EARN_PROVIDERS, type EarnProviderId } from "@sdp/types/provider-access";
import type { DatabaseExecutor } from "@/db/client";
import { sqlLiteralList } from "@/db/postgres-utils";
import { earnOrganizationIdsSql } from "./earn-organizations";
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
     )) THEN UPDATE SET status = 'archived'
     WHEN MATCHED AND o.held
       AND r.status IN (${sqlLiteralList(EARN_CUSTOMER_ROUTE_TRANSITIONS.active)})
       THEN UPDATE SET status = 'active'`,
    [JSON.stringify(observations)]
  );
}

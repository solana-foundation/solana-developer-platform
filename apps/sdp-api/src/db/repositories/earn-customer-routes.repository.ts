import type { SdpEnvironment } from "@sdp/types/api-keys";
import {
  EARN_CUSTOMER_ROUTE_TRANSITIONS,
  EARN_OPEN_CUSTOMER_ROUTE_STATUSES,
} from "@sdp/types/earn";
import type { DatabaseExecutor } from "@/db/client";
import { sqlLiteralList } from "@/db/postgres-utils";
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
       status = CASE WHEN route.status = 'archived' THEN 'pending' ELSE route.status END,
       next_check_at = now()`,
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

export interface CustomerRoute {
  owner_address: string;
  strategy_id: string;
  provider: string;
  vault_address: string;
  token_mint: string;
  share_mint: string;
}

export function listActiveCustomerRoutes(db: DatabaseExecutor, scope: OperationScope) {
  return db.queryMany<CustomerRoute>(
    `SELECT owner_address, strategy_id, provider, vault_address, token_mint, share_mint
       FROM earn_customer_routes
      WHERE organization_id = ? AND project_id = ? AND environment = ? AND status = 'active'`,
    [scope.organizationId, scope.projectId, scope.environment]
  );
}

interface CustomerRouteClaim extends CustomerRoute {
  build_id: string;
  last_valid_block_height: string;
  lease: string;
}

/** Claim oldest first. Shuffle just this batch so a slow provider cannot
 * keep the same owners at the back of the shared read deadline. */
export function claimCustomerRoutes(db: DatabaseExecutor, environment: SdpEnvironment) {
  return db.queryMany<CustomerRouteClaim>(
    `WITH claimed AS (
       UPDATE earn_customer_routes AS route SET next_check_at = now() + interval '1 minute'
        WHERE build_id IN (
          SELECT build_id FROM earn_customer_routes
           WHERE environment = ? AND next_check_at <= now()
             AND status IN (${sqlLiteralList(EARN_OPEN_CUSTOMER_ROUTE_STATUSES)})
           ORDER BY next_check_at, build_id LIMIT 128 FOR UPDATE SKIP LOCKED
        )
        RETURNING route.build_id, route.owner_address, route.strategy_id, route.provider,
                  route.vault_address, route.token_mint, route.share_mint,
                  route.last_valid_block_height, route.next_check_at::text AS lease
     ) SELECT * FROM claimed ORDER BY random()`,
    [environment]
  );
}

/** Cron owns only open routes, the sources eligible for archival. A tracked
 * position takes over once no prepared deposit can still land. */
export async function reconcileCustomerRoutes(
  db: DatabaseExecutor,
  observations: readonly { build_id: string; lease: string; held: boolean; expired: boolean }[]
) {
  if (!observations.length) return;
  await db.execute(
    `MERGE INTO earn_customer_routes r
     USING jsonb_to_recordset(?::jsonb)
       AS o(build_id text, lease timestamptz, held boolean, expired boolean)
        ON r.build_id = o.build_id AND r.next_check_at = o.lease
       AND r.status IN (${sqlLiteralList(EARN_CUSTOMER_ROUTE_TRANSITIONS.archived)})
     WHEN MATCHED AND o.expired AND (NOT o.held OR EXISTS (
       SELECT 1 FROM earn_positions p
        WHERE p.organization_id = r.organization_id AND p.project_id = r.project_id
          AND p.environment = r.environment AND p.owner_address = r.owner_address
          AND p.provider = r.provider AND p.vault_address = r.vault_address
          AND p.token_mint = r.token_mint AND p.share_mint = r.share_mint
          AND p.kind = 'vault_direct' AND p.activated_at IS NOT NULL AND p.closed_at IS NULL
          AND (NOT p.cost_basis_known OR EXISTS (
            SELECT 1 FROM earn_movements m WHERE m.position_id = p.id
              AND m.direction = 'deposit' AND m.status = 'finalized'
          ))
     )) THEN UPDATE SET status = 'archived'
     WHEN MATCHED AND o.held
       AND r.status IN (${sqlLiteralList(EARN_CUSTOMER_ROUTE_TRANSITIONS.active)})
       THEN UPDATE SET status = 'active'
     WHEN MATCHED AND NOT o.held
       AND r.status IN (${sqlLiteralList(EARN_CUSTOMER_ROUTE_TRANSITIONS.pending)})
       THEN UPDATE SET status = 'pending'`,
    [JSON.stringify(observations)]
  );
}

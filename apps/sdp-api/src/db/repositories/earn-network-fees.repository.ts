import type { DatabaseExecutor } from "@/db/client";

export interface LandedNetworkFee {
  attemptId: string | null;
  organizationId: string;
  lamports: string;
  /** Who the network charged, or null when the receipt does not say. */
  feePayer: string | null;
  /** Unix seconds, or null while the RPC has not dated the block. */
  blockTime: string | null;
}

/**
 * Keep the first fee recorded for an attempt, only when the network charged the payer its build
 * names: a custody review can accept an execution another account paid for. An id that names no
 * attempt, such as the request id of a movement older than operations, records nothing, and
 * neither does null. A fee read before its block had a time stays undated until a later read has
 * one.
 */
export function insertNetworkFee(db: DatabaseExecutor, fee: LandedNetworkFee): Promise<number> {
  return db.execute(
    // MATERIALIZED keeps the build lookup on its primary key. Inlined, the JSON operator is not
    // leakproof and row security would scan both build tables.
    `WITH attempt AS MATERIALIZED (
       SELECT id, organization_id, project_id, environment,
              build_ref ->> 'kind' AS build_kind, build_ref ->> 'id' AS build_id
         FROM operation_attempts WHERE id = ? AND organization_id = ?
     ), build AS (
       SELECT 'earn.strategy_transaction' AS kind, id, organization_id, project_id, environment,
              custody_wallet_id, owner_address, fee_mode,
              COALESCE(fee_payer, owner_address) AS fee_payer
         FROM earn_wallet_transactions
       UNION ALL
       SELECT 'earn.queued_transaction', id, organization_id, project_id, environment,
              custody_wallet_id, owner_address, fee_mode, COALESCE(fee_payer, owner_address)
         FROM earn_wallet_withdrawal_request_transactions
     )
     INSERT INTO operation_attempt_network_fees
       (attempt_id, organization_id, project_id, environment, owner_address,
        fee_mode, fee_payer, lamports, landed_at)
     SELECT attempt.id, attempt.organization_id, attempt.project_id, attempt.environment,
            CASE WHEN build.custody_wallet_id IS NULL THEN build.owner_address END,
            build.fee_mode, build.fee_payer, ?::bigint, to_timestamp(?::double precision)
       FROM attempt
       JOIN build ON build.kind = attempt.build_kind AND build.id = attempt.build_id
                 AND build.organization_id = attempt.organization_id
                 AND build.project_id = attempt.project_id
                 AND build.environment = attempt.environment
                 AND build.fee_payer = ?
     ON CONFLICT (attempt_id) DO UPDATE SET landed_at = EXCLUDED.landed_at
       WHERE operation_attempt_network_fees.landed_at IS NULL
         AND EXCLUDED.landed_at IS NOT NULL`,
    [fee.attemptId, fee.organizationId, fee.lamports, fee.blockTime, fee.feePayer]
  );
}

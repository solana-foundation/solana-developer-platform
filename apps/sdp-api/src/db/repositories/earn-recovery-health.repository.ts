import type { SdpEnvironment } from "@sdp/types/api-keys";
import {
  EARN_CONFIRMED_VAULT_WITHDRAWAL_ACTION_STATUSES,
  EARN_OPEN_VAULT_WITHDRAWAL_REQUEST_STATUSES,
} from "@sdp/types/earn";
import { TERMINAL_OPERATION_STATUSES } from "@sdp/types/operations";
import type { DatabaseClient } from "@/db/client";
import { sqlLiteralList } from "@/db/postgres-utils";
import {
  EARN_OBSERVATION_PREDICATES,
  EARN_PROVIDER_ORDER_CHECK_INTERVAL_SQL,
  EARN_PROVIDER_REPORT_STATUS_SQL,
} from "./earn-observation-claims";
import { FINALIZED_CURRENT_REDEMPTION_RELEASE_COVERS_REQUEST_SQL } from "./earn-redemption-release.repository";

/** All values describe outstanding durable work; the snapshot never claims or changes it. */
export interface EarnRecoveryHealth {
  queue: string;
  /** Null when the queue has an unreadable timestamp. */
  overdue_seconds: number | null;
  held_count: number;
  unreadable_timestamp_count: number;
}

/** How long a delivery without a recorded deadline may take before it is overdue. */
export const DELIVERY_INVESTIGATION_SECONDS = 24 * 60 * 60;

/**
 * One database round trip per minute, over active partial-index subsets only.
 * Provider delivery without a recorded deadline gets 24 elapsed hours before
 * investigation. Keep protocol deadlines in epoch seconds to preserve their range.
 *
 * An order its provider has not reported by then moves from `provider_delivery`
 * to `provider_unreported`, a count: SDP cannot tell whether it was delivered.
 */
export async function readEarnRecoveryHealth(
  db: DatabaseClient,
  environment: SdpEnvironment
): Promise<EarnRecoveryHealth[]> {
  const rows = await db.queryMany<{
    queue: string;
    overdue_seconds: number | string | null;
    held_count: number | string;
    unreadable_timestamp_count: number | string;
  }>(
    `WITH obligations AS (
      SELECT 'operations' AS queue,
        EXTRACT(EPOCH FROM MIN(operation.next_check_at)) AS due_epoch_seconds,
        0::bigint AS unreadable_timestamp_count
      FROM operations operation
      WHERE operation.environment = ? AND operation.next_check_at <= now()
        AND operation.status NOT IN (${sqlLiteralList(TERMINAL_OPERATION_STATUSES)})
        AND (operation.claim_until IS NULL OR operation.claim_until <= now())
        AND EXISTS (SELECT 1 FROM operation_attempts attempt
          WHERE attempt.operation_id = operation.id AND attempt.environment = operation.environment
            AND attempt.organization_id = operation.organization_id AND attempt.project_id = operation.project_id
            AND attempt.action_id = operation.action_id AND attempt.action_version = operation.action_version
            AND (attempt.execution_requested_at IS NOT NULL OR attempt.dispatch_started_at IS NOT NULL
              OR attempt.signed_transaction IS NOT NULL))
      UNION ALL
      SELECT 'accepted', EXTRACT(EPOCH FROM MIN(due.instant)), COUNT(*) - COUNT(due.instant)
      FROM operations operation JOIN operation_attempts attempt
        ON attempt.operation_id = operation.id AND attempt.environment = operation.environment
          AND attempt.organization_id = operation.organization_id AND attempt.project_id = operation.project_id
          AND attempt.action_id = operation.action_id AND attempt.action_version = operation.action_version
      CROSS JOIN LATERAL (VALUES (sdp_try_parse_timestamp(attempt.execution_requested_at))) AS due(instant)
      WHERE operation.environment = ? AND operation.next_check_at IS NOT NULL
        AND operation.status = 'queued' AND attempt.execution_requested_at IS NOT NULL
      UNION ALL
      SELECT 'movements', EXTRACT(EPOCH FROM MIN(due.instant)), COUNT(*) - COUNT(due.instant)
      FROM earn_movements item
      CROSS JOIN LATERAL (VALUES (
        COALESCE(item.observation_due_at, sdp_try_parse_timestamp(item.created_at))
      )) AS due(instant)
      WHERE item.environment = ? AND ${EARN_OBSERVATION_PREDICATES.movement}
        AND (item.observation_claim_until IS NULL OR item.observation_claim_until <= now())
      UNION ALL
      SELECT 'withdrawal_actions', EXTRACT(EPOCH FROM MIN(item.observation_due_at)), 0
      FROM earn_vault_withdrawal_request_actions item
      WHERE item.environment = ? AND item.observation_due_at IS NOT NULL
        AND ${EARN_OBSERVATION_PREDICATES.withdrawal_action}
        AND (item.observation_claim_until IS NULL OR item.observation_claim_until <= now())
      UNION ALL
      SELECT 'provider_poll', EXTRACT(EPOCH FROM MIN(due.instant)), COUNT(*) - COUNT(due.instant)
      FROM earn_movements
      CROSS JOIN LATERAL (VALUES (
        sdp_try_parse_timestamp(COALESCE(reconciliation_attempted_at, chain_finalized_at))
          + ${EARN_PROVIDER_ORDER_CHECK_INTERVAL_SQL}
      )) AS due(instant)
      WHERE environment = ? AND execution_model = 'vault_direct'
        AND status = 'confirmed' AND chain_finalized_at IS NOT NULL
        AND provider_data -> 'providerSettlementHold' IS NULL
      UNION ALL
      SELECT 'provider_delivery',
        EXTRACT(EPOCH FROM MIN(due.instant)) + ${DELIVERY_INVESTIGATION_SECONDS},
        COUNT(*) - COUNT(due.instant)
      FROM earn_movements
      CROSS JOIN LATERAL (VALUES (sdp_try_parse_timestamp(chain_finalized_at))) AS due(instant)
      WHERE environment = ? AND execution_model = 'vault_direct'
        AND status = 'confirmed' AND chain_finalized_at IS NOT NULL
        AND provider_data -> 'providerSettlementHold' IS NULL
        AND ${EARN_PROVIDER_REPORT_STATUS_SQL} = 'expected'
      UNION ALL
      SELECT 'queued_poll', EXTRACT(EPOCH FROM MIN(due.instant)), COUNT(*) - COUNT(due.instant)
      FROM earn_vault_withdrawal_requests request
      CROSS JOIN LATERAL (VALUES (
        sdp_try_parse_timestamp(COALESCE(request.next_check_at, request.updated_at))
      )) AS due(instant)
      WHERE request.environment = ? AND request.status IN (${sqlLiteralList(EARN_OPEN_VAULT_WITHDRAWAL_REQUEST_STATUSES)})
        AND NOT ${FINALIZED_CURRENT_REDEMPTION_RELEASE_COVERS_REQUEST_SQL}
        AND EXISTS (SELECT 1 FROM earn_vault_withdrawal_request_actions action
          WHERE action.withdrawal_request_id = request.id AND action.action = 'request'
            AND action.status IN (${sqlLiteralList(EARN_CONFIRMED_VAULT_WITHDRAWAL_ACTION_STATUSES)}))
      UNION ALL
      SELECT 'queued_delivery', MIN(due.epoch_seconds),
        COUNT(*) FILTER (WHERE due.epoch_seconds IS NULL
          OR due.epoch_seconds IN ('-Infinity'::numeric, 'Infinity'::numeric, 'NaN'::numeric))
      FROM earn_vault_withdrawal_requests request
      CROSS JOIN LATERAL (VALUES (
        COALESCE(request.deadline_timestamp, COALESCE(
          request.maturity_timestamp,
          EXTRACT(EPOCH FROM sdp_try_parse_timestamp(request.created_at))
        ) + ${DELIVERY_INVESTIGATION_SECONDS})
      )) AS due(epoch_seconds)
      WHERE request.environment = ? AND request.status IN (${sqlLiteralList(EARN_OPEN_VAULT_WITHDRAWAL_REQUEST_STATUSES)})
        AND NOT ${FINALIZED_CURRENT_REDEMPTION_RELEASE_COVERS_REQUEST_SQL}
      UNION ALL
      SELECT 'valuation', EXTRACT(EPOCH FROM MIN(due.instant)) + 3600,
        COUNT(*) - COUNT(due.instant)
      FROM earn_movements
      CROSS JOIN LATERAL (VALUES (sdp_try_parse_timestamp(settled_at))) AS due(instant)
      WHERE environment = ? AND execution_model = 'vault_direct'
        AND status = 'finalized' AND signature IS NOT NULL
        AND ((direction = 'withdrawal' AND token_amount_settled IS NULL)
          OR (provider = 'kamino' AND direction = 'deposit' AND deposit_receipt_observed_at IS NULL))
    ) SELECT queue,
        CASE WHEN unreadable_timestamp_count = 0
          THEN GREATEST(0, COALESCE(EXTRACT(EPOCH FROM now()) - due_epoch_seconds, 0))
        END AS overdue_seconds,
        0 AS held_count, unreadable_timestamp_count
      FROM obligations
      UNION ALL
      SELECT 'provider_hold', 0, COUNT(*) AS held_count, 0
      FROM earn_movements WHERE environment = ? AND execution_model = 'vault_direct'
        AND status = 'confirmed' AND chain_finalized_at IS NOT NULL
        AND provider_data -> 'providerSettlementHold' IS NOT NULL
      UNION ALL
      SELECT 'provider_unreported', 0, COUNT(*), 0
      FROM earn_movements WHERE environment = ? AND execution_model = 'vault_direct'
        AND status = 'confirmed' AND chain_finalized_at IS NOT NULL
        AND provider_data -> 'providerSettlementHold' IS NULL
        AND ${EARN_PROVIDER_REPORT_STATUS_SQL} = 'unreported'`,
    Array.from({ length: 11 }, () => environment)
  );
  return rows.map((row) => ({
    queue: row.queue,
    overdue_seconds: row.overdue_seconds === null ? null : Number(row.overdue_seconds),
    held_count: Number(row.held_count),
    unreadable_timestamp_count: Number(row.unreadable_timestamp_count),
  }));
}

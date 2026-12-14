import {
  CUSTODY_PROPOSAL_ACTIVE_PHASES,
  CUSTODY_PROPOSAL_AUTHORIZATION_STATES,
  CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT,
  CUSTODY_PROPOSAL_PROVIDER_PHASES,
  type CustodyProposalEvent,
  type CustodyProposalKind,
  type CustodyProposalState,
  custodyProposalStateSchema,
  transitionCustodyProposal,
} from "@sdp/types/custody-proposals";
import { z } from "zod";
import type { DatabaseExecutor } from "@/db/client";
import { rowColumns } from "@/db/row-columns";

/** Active provider phases as inline SQL literals for repository predicates. */
export const ACTIVE_PHASES_SQL = CUSTODY_PROPOSAL_ACTIVE_PHASES.map((phase) => `'${phase}'`).join(
  ", "
);

const nullableTimestampSchema = z.string().datetime().nullable();
export const custodyProposalStateColumnsSchema = z.object({
  provider_phase: z.enum(CUSTODY_PROPOSAL_PROVIDER_PHASES),
  authorization_state: z.enum(CUSTODY_PROPOSAL_AUTHORIZATION_STATES),
  provider_transaction_id: z.string().min(1).nullable(),
  provider_status: z.string().min(1).nullable(),
  provider_sub_status: z.string().nullable(),
  submission_started_at: nullableTimestampSchema,
  first_missing_at: nullableTimestampSchema,
  refused_at: nullableTimestampSchema,
  refusal_reason: z.string().min(1).nullable(),
  refusal_message: z.string().min(1).nullable(),
  cancel_requested_at: nullableTimestampSchema,
  cancel_attempt: z.number().int().min(0).max(CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT),
  cancel_declined_at: nullableTimestampSchema,
  cancel_acknowledged_at: nullableTimestampSchema,
  alerted_at: nullableTimestampSchema,
});

export function proposalStateFromColumns(value: Record<string, unknown>): CustodyProposalState {
  const row = custodyProposalStateColumnsSchema.parse(value);
  return custodyProposalStateSchema.parse({
    providerPhase: row.provider_phase,
    authorizationState: row.authorization_state,
    providerTransactionId: row.provider_transaction_id,
    providerStatus: row.provider_status,
    providerSubStatus: row.provider_sub_status,
    submissionStartedAt: row.submission_started_at,
    firstMissingAt: row.first_missing_at,
    refusal:
      row.refused_at === null
        ? null
        : { at: row.refused_at, reason: row.refusal_reason, message: row.refusal_message },
    cancelRequestedAt: row.cancel_requested_at,
    cancelAttempt: row.cancel_attempt,
    cancelDeclinedAt: row.cancel_declined_at,
    cancelAcknowledgedAt: row.cancel_acknowledged_at,
    alertedAt: row.alerted_at,
  });
}

export function stateValues(state: CustodyProposalState): readonly unknown[] {
  return [
    state.providerPhase,
    state.authorizationState,
    state.providerTransactionId,
    state.providerStatus,
    state.providerSubStatus,
    state.submissionStartedAt,
    state.firstMissingAt,
    state.refusal?.at ?? null,
    state.refusal?.reason ?? null,
    state.refusal?.message ?? null,
    state.cancelRequestedAt,
    state.cancelAttempt,
    state.cancelDeclinedAt,
    state.cancelAcknowledgedAt,
    state.alertedAt,
  ];
}

export const STATE_COLUMNS = [
  "provider_phase",
  "authorization_state",
  "provider_transaction_id",
  "provider_status",
  "provider_sub_status",
  "submission_started_at",
  "first_missing_at",
  "refused_at",
  "refusal_reason",
  "refusal_message",
  "cancel_requested_at",
  "cancel_attempt",
  "cancel_declined_at",
  "cancel_acknowledged_at",
  "alerted_at",
];

/** One lifecycle CAS for both kinds. The caller commits audits in this transaction. */
export async function persistCustodyProposalTransition(
  db: DatabaseExecutor,
  input: {
    id: string;
    organizationId: string;
    projectId: string;
    kind: CustodyProposalKind;
    expectedVersion: number;
    state: CustodyProposalState;
    event: CustodyProposalEvent;
  }
) {
  const result = transitionCustodyProposal(input.kind, input.state, input.event);
  if ("rejected" in result) return null;
  if (result.next === input.state && result.effects.length === 0) {
    const row = await db.queryOne(
      `SELECT ${rowColumns("custody_proposals")} FROM custody_proposals WHERE id = ? AND organization_id = ? AND project_id = ?
        AND kind = ? AND version = ? AND status = 'active'`,
      [input.id, input.organizationId, input.projectId, input.kind, input.expectedVersion]
    );
    return row ? { row, effects: result.effects } : null;
  }
  const row = await db.queryOne(
    `UPDATE custody_proposals
        SET ${STATE_COLUMNS.map((column) => `${column} = ?`).join(", ")},
            version = version + 1, updated_at = ?
      WHERE id = ? AND organization_id = ? AND project_id = ? AND kind = ?
        AND version = ? AND status = 'active'
      RETURNING ${rowColumns("custody_proposals")}`,
    [
      ...stateValues(result.next),
      input.event.at,
      input.id,
      input.organizationId,
      input.projectId,
      input.kind,
      input.expectedVersion,
    ]
  );
  return row ? { row, effects: result.effects } : null;
}

import {
  type CustodyProposalEvent,
  createCustodyProposalState,
  isTerminalCustodyProposalPhase,
} from "@sdp/types/custody-proposals";
import { fireblocksSigningPhase } from "@sdp/types/fireblocks";
import { z } from "zod";
import type { DatabaseExecutor } from "@/db/client";
import { conflict } from "@/lib/errors";
import { MAX_CUSTODY_SIGNING_TIMEOUT_MS } from "@/services/custody/signing/signing-timeout";
import { STATE_COLUMNS, stateValues } from "./custody-proposal-lifecycle";
import type {
  FireblocksProposalScope,
  FireblocksSigningProposalRow,
} from "./fireblocks-signing-proposal";
import { signingProposalStatus } from "./fireblocks-signing-proposal";

const legacySchema = z.object({
  id: z.string(),
  organization_id: z.string(),
  project_id: z.string(),
  custody_wallet_id: z.string(),
  connection_id: z.string(),
  account_fingerprint: z.string(),
  vault_account_id: z.string(),
  source_address: z.string(),
  asset_id: z.string(),
  operation: z.enum(["RAW", "PROGRAM_CALL"]),
  provider_transaction_id: z.string().nullable(),
  status: z.string(),
  request_id: z.string().nullable(),
  cancel_requested_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  last_polled_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type LegacySigningProposal = z.infer<typeof legacySchema>;

export type SigningStopReason = "deadline_elapsed" | "operator_cancelled" | "request_ended";

/** The refusal message a stop records for its reason, shared by every stop path. */
export function signingStopMessage(reason: SigningStopReason): string {
  return reason === "deadline_elapsed"
    ? "The signing deadline elapsed"
    : "The signing request was cancelled";
}

/** Rollout-only input. Old writers are adopted through the canonical reducer. */
export async function lockLegacySigningProposal(
  db: DatabaseExecutor,
  scope: FireblocksProposalScope,
  id: string
) {
  const row = await db.queryOne(
    `SELECT * FROM fireblocks_signing_proposals WHERE id = ? AND organization_id = ? AND project_id = ? FOR UPDATE`,
    [id, scope.organizationId, scope.projectId]
  );
  return row ? legacySchema.parse(row) : null;
}

/** Compatibility output, atomic with the canonical CAS. Never authoritative for new writers. */
export async function projectLegacySigningProposal(
  db: DatabaseExecutor,
  row: FireblocksSigningProposalRow
): Promise<void> {
  await db.execute(
    `INSERT INTO fireblocks_signing_proposals
     (id, organization_id, project_id, custody_wallet_id, connection_id, account_fingerprint,
      vault_account_id, source_address, asset_id, operation, request_id, provider_transaction_id,
      status, cancel_requested_at, finished_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET provider_transaction_id = EXCLUDED.provider_transaction_id,
       status = EXCLUDED.status, cancel_requested_at = EXCLUDED.cancel_requested_at,
       finished_at = EXCLUDED.finished_at, updated_at = EXCLUDED.updated_at
     WHERE fireblocks_signing_proposals.organization_id = EXCLUDED.organization_id
       AND fireblocks_signing_proposals.project_id = EXCLUDED.project_id`,
    [
      row.id,
      row.organization_id,
      row.project_id,
      row.custody_wallet_id,
      row.binding.connectionId,
      row.binding.accountFingerprint,
      row.binding.vaultAccountId,
      row.binding.sourceAddress,
      row.binding.assetId,
      row.binding.operation,
      row.request_id,
      row.state.providerTransactionId,
      signingProposalStatus(row),
      row.state.refusal?.at ?? null,
      isTerminalCustodyProposalPhase(row.state.providerPhase) ? row.updated_at : null,
      row.created_at,
      row.updated_at,
    ]
  );
}

/** Older rows did not record a movement or deadline. Preserve that provenance explicitly;
 * their conservative deadline is the old signing cap, never renewed by an observation. */
export async function adoptLegacySigningProposal(
  db: DatabaseExecutor,
  legacy: LegacySigningProposal
) {
  const inserted = await db.queryOne(
    `INSERT INTO custody_proposals
     (id, organization_id, project_id, custody_wallet_id, kind, provider, binding,
      signing_deadline, movement, request_id, signing_origin,
      ${STATE_COLUMNS.join(", ")}, next_check_at, last_polled_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'sign_only', 'fireblocks', ?::jsonb, ?, NULL, ?, 'legacy',
       ${STATE_COLUMNS.map(() => "?").join(", ")}, ?, ?, ?, ?) RETURNING *`,
    [
      legacy.id,
      legacy.organization_id,
      legacy.project_id,
      legacy.custody_wallet_id,
      JSON.stringify({
        connectionId: legacy.connection_id,
        accountFingerprint: legacy.account_fingerprint,
        vaultAccountId: legacy.vault_account_id,
        sourceAddress: legacy.source_address,
        assetId: legacy.asset_id,
        operation: legacy.operation,
      }),
      new Date(Date.parse(legacy.created_at) + MAX_CUSTODY_SIGNING_TIMEOUT_MS).toISOString(),
      legacy.request_id,
      ...stateValues(createCustodyProposalState()),
      legacy.created_at,
      legacy.last_polled_at,
      legacy.created_at,
      legacy.updated_at,
    ]
  );
  if (!inserted) throw conflict("Legacy signing proposal could not be adopted");
  return inserted;
}

/** The legacy facts a canonical row is still missing, in application order. */
export function legacySigningProposalEvents(
  row: FireblocksSigningProposalRow,
  legacy: LegacySigningProposal
): CustodyProposalEvent[] {
  const events: CustodyProposalEvent[] = [];
  if (
    legacy.cancel_requested_at !== null &&
    !isTerminalCustodyProposalPhase(row.state.providerPhase)
  )
    events.push({
      type: "admission_refused",
      at: legacy.cancel_requested_at,
      reason: "request_ended",
      message: signingStopMessage("request_ended"),
    });
  if (
    legacy.provider_transaction_id !== null &&
    (row.state.providerTransactionId !== legacy.provider_transaction_id ||
      row.state.providerStatus !== legacy.status)
  ) {
    const observedAt = legacy.finished_at ?? legacy.updated_at;
    if (Date.parse(observedAt) >= Date.parse(row.signing_deadline))
      events.push({
        type: "admission_refused",
        at: row.signing_deadline,
        reason: "deadline_elapsed",
        message: signingStopMessage("deadline_elapsed"),
      });
    events.push({
      type: "observed",
      at: observedAt,
      phase: fireblocksSigningPhase(legacy.status),
      providerTransactionId: legacy.provider_transaction_id,
      providerStatus: legacy.status,
      providerSubStatus: null,
    });
  } else if (legacy.finished_at !== null && row.state.providerTransactionId === null) {
    events.push({
      type: "submission_refused",
      at: legacy.updated_at,
      error: "Provider never accepted signing request",
    });
  }
  return events;
}

/** The legacy twin must be rewritten when any projected fact diverges from the canonical row. */
export function legacySigningProposalDrifted(
  row: FireblocksSigningProposalRow,
  legacy: LegacySigningProposal
): boolean {
  return (
    legacy.status !== signingProposalStatus(row) ||
    legacy.provider_transaction_id !== row.state.providerTransactionId ||
    legacy.cancel_requested_at !== (row.state.refusal?.at ?? null) ||
    legacy.updated_at > row.updated_at
  );
}

import { isTerminalCustodyProposalPhase } from "@sdp/types/custody-proposals";
import { z } from "zod";
import type { DatabaseExecutor } from "@/db/client";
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

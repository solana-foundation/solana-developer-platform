import { BYOK_CUSTODY_PROVIDERS, PROVIDER_CREDENTIAL_UNENDED_STATUSES } from "@sdp/types/custody";
import {
  HELIUS_RINGS_IN_PROGRESS_OPERATION_STATUSES,
  HELIUS_RINGS_SETTLED_OPERATION_STATUSES,
} from "@sdp/types/helius-rings";
import { TERMINAL_OPERATION_STATUSES } from "@sdp/types/operations";
import type { DatabaseClient, DatabaseExecutor } from "@/db/client";
import { sqlLiteralList } from "@/db/postgres-utils";
import { ACTIVE_PHASES_SQL } from "@/db/repositories/custody-proposal-lifecycle";
import {
  LEGACY_FIREBLOCKS_TRANSFER_PENDING_SQL,
  LEGACY_SIGNING_UNADOPTED_SQL,
} from "@/db/repositories/fireblocks-reconciliation.repository";
import { insertSecretRetirement } from "@/db/repositories/secret-retirement.repository.postgres";

/**
 * Secret material a deleted organization still holds, moved into each store's
 * own terminal state so the existing cleanup jobs destroy it:
 *
 * - Privy and Fireblocks Credentials in Secret Manager: deactivated (or a
 *   retired one made due) with their Connections, so the container scan in
 *   `cleanup-provider-credential-secrets` destroys every version.
 * - Other Secret Manager Credentials (Helius Rings): no container scan owns
 *   them, so each version moves into `secret_retirements` for
 *   `retire-secrets`, and the row stops naming it.
 * - Ciphertext held in Postgres (`encrypted_db` Credentials, Fireblocks CSR
 *   keys, legacy custody configs, private channel SPC credentials): erased in
 *   place, which is how each of those stores already ends.
 *
 * Kept: a self-hosted `local` custody config, whose ciphertext is the wallet's
 * signing key itself.
 */

// The BYOK providers own scanned Secret Manager containers.
const CONTAINER_PROVIDERS = `(${sqlLiteralList(BYOK_CUSTODY_PROVIDERS)})`;
const UNENDED = `(${sqlLiteralList(PROVIDER_CREDENTIAL_UNENDED_STATUSES)})`;
const RINGS_SETTLED = `(${sqlLiteralList(HELIUS_RINGS_SETTLED_OPERATION_STATUSES)})`;
const RINGS_IN_PROGRESS = `(${sqlLiteralList(HELIUS_RINGS_IN_PROGRESS_OPERATION_STATUSES)})`;
const OPERATION_TERMINAL = `(${sqlLiteralList(TERMINAL_OPERATION_STATUSES)})`;

// How long an unsigned Rings operation may go untouched before it is treated as
// abandoned: well past any request that builds, proves and signs one.
const RINGS_PREPARATION_WINDOW = "interval '30 minutes'";

// Each clause is a secret the retirement below still has to move. A row it has
// moved matches none of them, so the sweep stops selecting the organization.
const HOLDS_SECRETS = `(
  EXISTS (SELECT 1 FROM provider_credentials pc
    WHERE pc.organization_id = o.id AND pc.source = 'stored' AND (
      (pc.storage_backend = 'encrypted_db' AND pc.encrypted_secret_payload IS NOT NULL)
      OR (pc.storage_backend = 'gcp_secret_manager' AND pc.provider IN ${CONTAINER_PROVIDERS}
        AND (pc.status IN ${UNENDED}
          OR (pc.status = 'retired' AND pc.secret_retention_expires_at::timestamptz > clock_timestamp())))
      OR (pc.storage_backend = 'gcp_secret_manager' AND pc.provider NOT IN ${CONTAINER_PROVIDERS}
        AND pc.secret_version_ref IS NOT NULL)))
  OR EXISTS (SELECT 1 FROM custody_connections c
    WHERE c.organization_id = o.id AND c.status <> 'deactivated')
  OR EXISTS (SELECT 1 FROM helius_rings_connections h
    WHERE h.organization_id = o.id AND h.status <> 'deactivated')
  OR EXISTS (SELECT 1 FROM fireblocks_csr_requests csr
    WHERE csr.organization_id = o.id AND csr.encrypted_private_key IS NOT NULL)
  OR EXISTS (SELECT 1 FROM custody_configs cc
    WHERE cc.organization_id = o.id AND cc.config_encrypted IS NOT NULL
      AND cc.provider <> 'local')
  OR EXISTS (SELECT 1 FROM private_channel_users pcu
    WHERE pcu.organization_id = o.id AND pcu.spc_credential_ciphertext IS NOT NULL)
)`;

// Retirement waits for every piece of work that still needs the org's
// Credentials or Connections: cancelling or observing a provider proposal
// (canonical, or a legacy sign-only row an older revision wrote and the
// reconciliation worker has not adopted yet), an unfinished Earn operation
// bound to a provider proposal, and reconciling a Helius Rings
// operation through its pinned connection. A Rings operation with signed bytes
// or a started submission may be on chain, so it waits until it settles; a
// signed failure is voided by the Rings poll once its blockhash expires with no
// record on chain or in Photon. One without either can reach no chain: it waits
// only while the request preparing it may still be running, since nothing
// advances a `draft`, `preparing` or retired `approval_required` row a crash
// left behind. It waits for a terminal result, however long that takes; the
// sweep logs each org it keeps waiting on.
const AWAITS_CUSTODY_WORK = `(
  EXISTS (SELECT 1 FROM custody_proposals cp
    WHERE cp.organization_id = o.id AND cp.status = 'active'
      AND cp.provider_phase IN (${ACTIVE_PHASES_SQL}))
  OR EXISTS (SELECT 1 FROM fireblocks_signing_proposals sp
    WHERE sp.organization_id = o.id AND ${LEGACY_SIGNING_UNADOPTED_SQL})
  OR EXISTS (SELECT 1 FROM payment_transfers pt
    WHERE pt.organization_id = o.id AND ${LEGACY_FIREBLOCKS_TRANSFER_PENDING_SQL})
  OR EXISTS (SELECT 1 FROM operation_attempts a
    JOIN operations op ON op.id = a.operation_id
    WHERE op.organization_id = o.id AND op.status NOT IN ${OPERATION_TERMINAL}
      AND a.proposal_binding IS NOT NULL)
  OR EXISTS (SELECT 1 FROM helius_rings_operations op
    WHERE op.organization_id = o.id AND op.state NOT IN ${RINGS_SETTLED}
      AND (op.outer_tx_signature IS NOT NULL OR op.signed_transaction IS NOT NULL
        OR op.submission_started_at IS NOT NULL
        OR (op.state IN ${RINGS_IN_PROGRESS}
          AND op.updated_at::timestamptz > clock_timestamp() - ${RINGS_PREPARATION_WINDOW})))
)`;

// Time since the soft delete. An organization deleted before deleted_at was
// recorded falls back to its last update, which the deletion set.
const WAITING_MS = `floor(extract(epoch FROM
  clock_timestamp() - COALESCE(o.deleted_at, o.updated_at)::timestamptz) * 1000)`;

export interface DeletedOrganizationProposal {
  id: string;
  project_id: string;
}

export interface RetiredOrganizationSecrets {
  credentials: number;
  queuedVersions: number;
  connections: number;
  csrKeys: number;
  custodyConfigs: number;
  privateChannelCredentials: number;
}

export type OrganizationSecretRetirement =
  | { outcome: "retired"; retired: RetiredOrganizationSecrets }
  /** `waitingMs` counts from the soft delete. */
  | { outcome: "awaiting_custody_work"; waitingMs: number }
  | { outcome: "not_deleted" };

export class DeletedOrganizationSecretsStore {
  constructor(private readonly db: DatabaseClient) {}

  /** System sweep: deleted organizations that still hold a secret, ready ones first. */
  async listHolding(limit: number): Promise<string[]> {
    const rows = await this.db.queryMany<{ id: string }>(
      `SELECT o.id FROM organizations o
       WHERE o.status = 'deleted' AND ${HOLDS_SECRETS}
       ORDER BY ${AWAITS_CUSTODY_WORK}, o.updated_at, o.id LIMIT ?`,
      [limit]
    );
    return rows.map((row) => row.id);
  }

  /** Active Fireblocks sign-only requests, which no re-admission ever refuses. */
  listActiveSigningProposals(organizationId: string): Promise<DeletedOrganizationProposal[]> {
    return this.db.queryMany<DeletedOrganizationProposal>(
      `SELECT cp.id, cp.project_id FROM custody_proposals cp
       JOIN organizations o ON o.id = cp.organization_id AND o.status = 'deleted'
       WHERE cp.organization_id = ? AND cp.kind = 'sign_only' AND cp.provider = 'fireblocks'
         AND cp.status = 'active' AND cp.provider_phase IN (${ACTIVE_PHASES_SQL})
       ORDER BY cp.created_at, cp.id`,
      [organizationId]
    );
  }

  /**
   * Bring every pending transfer proposal forward in the recovery sweep, whose
   * re-admission refuses a deleted organization and cancels at the provider.
   */
  async requestTransferProposalRecheck(organizationId: string, now: string): Promise<void> {
    await this.db.execute(
      `UPDATE custody_proposals cp SET recheck_requested_at = COALESCE(cp.recheck_requested_at, ?)
       FROM organizations o
       WHERE o.id = cp.organization_id AND o.status = 'deleted'
         AND cp.organization_id = ? AND cp.kind = 'transfer' AND cp.status = 'active'
         AND cp.provider_phase IN (${ACTIVE_PHASES_SQL})`,
      [now, organizationId]
    );
  }

  /**
   * Move every secret the organization holds into its terminal state, in one
   * transaction. Idempotent, and a no-op unless the organization is deleted.
   *
   * @returns What moved, or why nothing did: the organization is not deleted,
   *   or still has custody work that needs its Credentials or Connections.
   */
  retire(organizationId: string): Promise<OrganizationSecretRetirement> {
    return this.db.transaction(async (tx) => {
      const org = await tx.queryOne<{ id: string }>(
        "SELECT id FROM organizations WHERE id = ? AND status = 'deleted' FOR NO KEY UPDATE",
        [organizationId]
      );
      if (!org) return { outcome: "not_deleted" };
      // Sign-only proposal inserts and Rings operations share-lock the Connection
      // they pin, so holding every Connection makes the wait check below final:
      // no new work can start on a Connection between the check and its
      // deactivation. (A transfer proposal belongs to a payment the check already
      // waits on.) The organization lock serializes retirements without blocking
      // the foreign-key checks those inserts take on it, so they cannot deadlock
      // against the Connection locks.
      await tx.queryMany(
        `SELECT id FROM custody_connections WHERE organization_id = ?
         ORDER BY project_id, id FOR UPDATE`,
        [organizationId]
      );
      await tx.queryMany(
        `SELECT id FROM helius_rings_connections WHERE organization_id = ?
         ORDER BY project_id, id FOR UPDATE`,
        [organizationId]
      );
      const state = await tx.queryOne<{ awaits: boolean; waiting_ms: string }>(
        `SELECT ${AWAITS_CUSTODY_WORK} AS awaits, ${WAITING_MS} AS waiting_ms
         FROM organizations o WHERE o.id = ?`,
        [organizationId]
      );
      if (!state) throw new Error("Deleted organization disappeared while locked");
      if (state.awaits)
        return { outcome: "awaiting_custody_work", waitingMs: Number(state.waiting_ms) };
      return { outcome: "retired", retired: await retireWithin(tx, organizationId) };
    });
  }

  /**
   * Every deleted organization still waiting on custody work, however many
   * the sweep's batch reaches: how many, and the longest wait.
   */
  async waitingSummary(): Promise<{ waiting: number; oldestWaitingMs: number }> {
    const row = await this.db.queryOne<{ waiting: number; oldest_waiting_ms: string | null }>(
      `SELECT count(*)::int AS waiting, max(${WAITING_MS})::text AS oldest_waiting_ms
       FROM organizations o
       WHERE o.status = 'deleted' AND ${HOLDS_SECRETS} AND ${AWAITS_CUSTODY_WORK}`
    );
    if (!row) throw new Error("Missing deleted organization wait summary");
    return { waiting: row.waiting, oldestWaitingMs: Number(row.oldest_waiting_ms ?? 0) };
  }
}

async function retireWithin(
  tx: DatabaseExecutor,
  organizationId: string
): Promise<RetiredOrganizationSecrets> {
  // Connections first: the container scan destroys a version only once no live
  // Connection references its Credential.
  const custodyConnections = await tx.execute(
    `UPDATE custody_connections SET status = 'deactivated',
       deactivated_at = COALESCE(deactivated_at, sdp_iso_now()), updated_at = sdp_iso_now()
     WHERE organization_id = ? AND status <> 'deactivated'`,
    [organizationId]
  );
  const ringsConnections = await tx.execute(
    `UPDATE helius_rings_connections SET status = 'deactivated', is_default = FALSE,
       deactivated_at = COALESCE(deactivated_at, sdp_iso_now()), updated_at = sdp_iso_now()
     WHERE organization_id = ? AND status <> 'deactivated'`,
    [organizationId]
  );

  // Ciphertext in Postgres dies with its column. A retired row without
  // ciphertext carries no retention marker (provider_credentials_secret_location_check).
  const encrypted = await tx.execute(
    `UPDATE provider_credentials SET encrypted_secret_payload = NULL,
       status = CASE WHEN status IN ${UNENDED} THEN 'deactivated'
                     ELSE status END,
       deactivated_at = CASE WHEN status IN ${UNENDED}
                             THEN sdp_iso_now() ELSE deactivated_at END,
       secret_retention_expires_at = NULL, updated_at = sdp_iso_now()
     WHERE organization_id = ? AND source = 'stored' AND storage_backend = 'encrypted_db'
       AND encrypted_secret_payload IS NOT NULL`,
    [organizationId]
  );

  // Container-scanned Credentials: deactivated with a due retention marker, the
  // state a Credential deactivation leaves. A `creating` row is left to the
  // scan, which abandons it once no Connection references it.
  const contained = await tx.execute(
    `UPDATE provider_credentials SET status = 'deactivated', deactivated_at = sdp_iso_now(),
       secret_retention_expires_at = sdp_iso_now(), updated_at = sdp_iso_now()
     WHERE organization_id = ? AND source = 'stored' AND storage_backend = 'gcp_secret_manager'
       AND provider IN ${CONTAINER_PROVIDERS} AND status IN ${UNENDED}`,
    [organizationId]
  );
  const retiredDue = await tx.execute(
    `UPDATE provider_credentials SET secret_retention_expires_at = sdp_iso_now(),
       updated_at = sdp_iso_now()
     WHERE organization_id = ? AND source = 'stored' AND storage_backend = 'gcp_secret_manager'
       AND provider IN ${CONTAINER_PROVIDERS} AND status = 'retired'
       AND secret_retention_expires_at::timestamptz > clock_timestamp()`,
    [organizationId]
  );
  // Scan the organization's containers on the next tick rather than at their
  // fixed revisit time.
  await tx.execute(
    `UPDATE provider_credentials SET secret_next_scan_at = clock_timestamp()
     WHERE organization_id = ? AND secret_next_scan_at > clock_timestamp()`,
    [organizationId]
  );

  // Credentials no container scan owns hand their version to the retirement
  // queue in the same transaction that stops naming it, so it is always on
  // record in exactly one place.
  const uncontained = await tx.queryMany<{
    id: string;
    secret_ref: string | null;
    secret_version_ref: string;
  }>(
    `SELECT id, secret_ref, secret_version_ref FROM provider_credentials
     WHERE organization_id = ? AND source = 'stored' AND storage_backend = 'gcp_secret_manager'
       AND provider NOT IN ${CONTAINER_PROVIDERS} AND secret_version_ref IS NOT NULL
     ORDER BY id FOR UPDATE`,
    [organizationId]
  );
  for (const row of uncontained) {
    await insertSecretRetirement(tx, {
      organizationId,
      sourceId: row.id,
      storageBackend: "gcp_secret_manager",
      secretRef: row.secret_ref,
      secretVersionRef: row.secret_version_ref,
      error: "organization_deleted",
    });
  }
  if (uncontained.length > 0) {
    await tx.execute(
      `UPDATE provider_credentials SET secret_version_ref = NULL,
         status = CASE WHEN status = 'retired' THEN status ELSE 'deactivated' END,
         deactivated_at = COALESCE(deactivated_at, sdp_iso_now()),
         secret_retention_expires_at = NULL, updated_at = sdp_iso_now()
       WHERE organization_id = ? AND id IN (SELECT jsonb_array_elements_text(?::jsonb))`,
      [organizationId, JSON.stringify(uncontained.map((row) => row.id))]
    );
  }

  const csrKeys = await tx.execute(
    `UPDATE fireblocks_csr_requests SET status = 'archived', encrypted_private_key = NULL
     WHERE organization_id = ? AND encrypted_private_key IS NOT NULL`,
    [organizationId]
  );
  const custodyConfigs = await tx.execute(
    // A self-hosted `local` config holds the wallet's own signing key, the only
    // way to its balances and authorities, so it is kept rather than erased.
    `UPDATE custody_configs SET status = 'archived', config_encrypted = NULL,
       updated_at = sdp_iso_now()
     WHERE organization_id = ? AND config_encrypted IS NOT NULL AND provider <> 'local'`,
    [organizationId]
  );
  const privateChannelCredentials = await tx.execute(
    `UPDATE private_channel_users SET spc_credential_ciphertext = NULL,
       disabled_at = COALESCE(disabled_at, sdp_iso_now()), updated_at = sdp_iso_now()
     WHERE organization_id = ? AND spc_credential_ciphertext IS NOT NULL`,
    [organizationId]
  );

  return {
    credentials: encrypted + contained + retiredDue + uncontained.length,
    queuedVersions: uncontained.length,
    connections: custodyConnections + ringsConnections,
    csrKeys,
    custodyConfigs,
    privateChannelCredentials,
  };
}

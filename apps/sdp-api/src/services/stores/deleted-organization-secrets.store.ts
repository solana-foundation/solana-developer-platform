import {
  FIREBLOCKS_CSR_OPEN_STATUSES,
  PROVIDER_CREDENTIAL_UNENDED_STATUSES,
} from "@sdp/types/custody";
import {
  HELIUS_RINGS_IN_PROGRESS_OPERATION_STATUSES,
  HELIUS_RINGS_SETTLED_OPERATION_STATUSES,
} from "@sdp/types/helius-rings";
import { TERMINAL_OPERATION_STATUSES } from "@sdp/types/operations";
import type { DatabaseClient, DatabaseExecutor } from "@/db/client";
import { sqlLiteralList } from "@/db/postgres-utils";
import { ACTIVE_PHASES_SQL } from "@/db/repositories/custody-proposal-lifecycle";
import { insertSecretRetirement } from "@/db/repositories/secret-retirement.repository.postgres";
import { SECRET_CONTAINER_PROVIDERS_SQL } from "./provider-credential-secret-cleanup.store";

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
 * - Fireblocks CSR keys in Safe Proxy: expired, so `retire-secrets` destroys
 *   every version of a CSR no Credential took over.
 * - Ciphertext held in Postgres (`encrypted_db` Credentials, private channel
 *   SPC credentials): erased in place, which is how each of those stores
 *   already ends.
 */

const UNENDED = `(${sqlLiteralList(PROVIDER_CREDENTIAL_UNENDED_STATUSES)})`;
const OPEN_CSR_KEY = `csr.status IN (${sqlLiteralList(FIREBLOCKS_CSR_OPEN_STATUSES)})
  AND csr.provider_credential_id IS NOT NULL`;
const LIVE_CSR_KEY = `${OPEN_CSR_KEY} AND sdp_try_parse_timestamp(csr.expires_at) > clock_timestamp()`;
const CONTAINER_CREDENTIAL = `pc.storage_backend = 'gcp_secret_manager'
  AND pc.provider IN ${SECRET_CONTAINER_PROVIDERS_SQL}`;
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
      OR (${CONTAINER_CREDENTIAL}
        AND (pc.status IN ${UNENDED}
          OR (pc.status = 'retired' AND sdp_try_parse_timestamp(pc.secret_retention_expires_at) > clock_timestamp())))
      OR (pc.storage_backend = 'gcp_secret_manager' AND pc.provider NOT IN ${SECRET_CONTAINER_PROVIDERS_SQL}
        AND pc.secret_version_ref IS NOT NULL)))
  OR EXISTS (SELECT 1 FROM custody_connections c
    WHERE c.organization_id = o.id AND c.status <> 'deactivated')
  OR EXISTS (SELECT 1 FROM helius_rings_connections h
    WHERE h.organization_id = o.id AND h.status <> 'deactivated')
  OR EXISTS (SELECT 1 FROM fireblocks_csr_requests csr
    WHERE csr.organization_id = o.id AND ${LIVE_CSR_KEY})
  OR EXISTS (SELECT 1 FROM private_channel_users pcu
    WHERE pcu.organization_id = o.id AND pcu.spc_credential_ciphertext IS NOT NULL)
)`;

// These deadlines hold their secrets without taking a slot from actionable
// retirement work. A NULL retention marker can already be cleared.
const HAS_UNREADABLE_SECRET_DEADLINE = `(
  EXISTS (SELECT 1 FROM fireblocks_csr_requests csr
    WHERE csr.organization_id = o.id AND ${OPEN_CSR_KEY}
      AND sdp_try_parse_timestamp(csr.expires_at) IS NULL)
  OR EXISTS (SELECT 1 FROM provider_credentials pc
    WHERE pc.organization_id = o.id AND pc.source = 'stored' AND ${CONTAINER_CREDENTIAL}
      AND pc.status = 'retired' AND pc.secret_retention_expires_at IS NOT NULL
      AND sdp_try_parse_timestamp(pc.secret_retention_expires_at) IS NULL)
)`;

// Retirement waits for every piece of work that still needs the org's
// Credentials or Connections: cancelling or observing a provider proposal,
// an unfinished Earn operation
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
  OR EXISTS (SELECT 1 FROM operation_attempts a
    JOIN operations op ON op.id = a.operation_id
    WHERE op.organization_id = o.id AND op.status NOT IN ${OPERATION_TERMINAL}
      AND a.proposal_binding IS NOT NULL)
  OR EXISTS (SELECT 1 FROM helius_rings_operations op
    WHERE op.organization_id = o.id AND op.state NOT IN ${RINGS_SETTLED}
      AND (op.outer_tx_signature IS NOT NULL OR op.signed_transaction IS NOT NULL
        OR op.submission_started_at IS NOT NULL
        OR (op.state IN ${RINGS_IN_PROGRESS}
          AND (sdp_try_parse_timestamp(op.updated_at) <= clock_timestamp() - ${RINGS_PREPARATION_WINDOW}) IS NOT TRUE)))
)`;

// When the soft delete happened. 0259 backfilled deleted_at; only an
// organization the previous image deleted during that rollout falls back to
// its last update, which the deletion set. NULL when the stored time is
// unreadable, so that wait has no known age.
const WAIT_START = "sdp_try_parse_timestamp(COALESCE(o.deleted_at, o.updated_at))";
const WAITING_MS = `floor(extract(epoch FROM clock_timestamp() - ${WAIT_START}) * 1000)`;

export interface DeletedOrganizationProposal {
  id: string;
  project_id: string;
}

export interface RetiredOrganizationSecrets {
  credentials: number;
  queuedVersions: number;
  connections: number;
  csrKeys: number;
  privateChannelCredentials: number;
}

export type OrganizationSecretRetirement =
  | {
      outcome: "retired" | "blocked_by_unreadable_deadlines";
      retired: RetiredOrganizationSecrets;
    }
  /** `waitingMs` counts from the soft delete; null when that time is unreadable. */
  | { outcome: "awaiting_custody_work"; waitingMs: number | null }
  | { outcome: "not_deleted" };

export class DeletedOrganizationSecretsStore {
  constructor(private readonly db: DatabaseClient) {}

  /**
   * System sweep: deleted organizations that still hold a secret, ready ones
   * first. Random within each group, so organizations that keep waiting cannot
   * fill every batch and keep later ones from their cancellations and checks.
   */
  async listHolding(limit: number): Promise<string[]> {
    const rows = await this.db.queryMany<{ id: string }>(
      `SELECT o.id FROM organizations o
       WHERE o.status = 'deleted' AND ${HOLDS_SECRETS}
       ORDER BY ${AWAITS_CUSTODY_WORK}, random() LIMIT ?`,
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
       ORDER BY sdp_try_parse_timestamp(cp.created_at), cp.id`,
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
   * @returns What moved and whether unreadable deadlines are still holding
   *   secrets, or why the organization could not start retirement.
   */
  retire(organizationId: string): Promise<OrganizationSecretRetirement> {
    return this.db.transaction(async (tx) => {
      // Sign-only proposal inserts and Rings operations share-lock the Connection
      // they pin, so holding every Connection first makes the wait check below
      // final: work that started on a Connection has committed by the time the
      // check's statement reads, and none can start before its deactivation. (A
      // transfer proposal belongs to a payment the check already waits on.)
      const deleted = "(SELECT id FROM organizations WHERE id = ? AND status = 'deleted')";
      await tx.queryMany(
        `SELECT id FROM custody_connections WHERE organization_id IN ${deleted}
         ORDER BY project_id, id FOR UPDATE`,
        [organizationId]
      );
      await tx.queryMany(
        `SELECT id FROM helius_rings_connections WHERE organization_id IN ${deleted}
         ORDER BY project_id, id FOR UPDATE`,
        [organizationId]
      );
      // The organization lock serializes retirements without blocking the
      // foreign-key checks those inserts take on it.
      const state = await tx.queryOne<{
        awaits: boolean;
        waiting_ms: string | null;
        has_unreadable_deadlines: boolean;
      }>(
        `SELECT ${AWAITS_CUSTODY_WORK} AS awaits, ${WAITING_MS} AS waiting_ms,
           ${HAS_UNREADABLE_SECRET_DEADLINE} AS has_unreadable_deadlines
         FROM organizations o WHERE o.id = ? AND o.status = 'deleted' FOR NO KEY UPDATE`,
        [organizationId]
      );
      if (!state) return { outcome: "not_deleted" };
      if (state.awaits)
        return {
          outcome: "awaiting_custody_work",
          waitingMs: state.waiting_ms === null ? null : Number(state.waiting_ms),
        };
      return {
        outcome: state.has_unreadable_deadlines ? "blocked_by_unreadable_deadlines" : "retired",
        retired: await retireWithin(tx, organizationId),
      };
    });
  }

  /**
   * Count custody waits and organizations with unreadable secret deadlines
   * across all deleted organizations, including those outside the sweep batch.
   */
  async waitingSummary(): Promise<{
    waiting: number;
    oldestWaitingMs: number | null;
    unknownWaits: number;
    blockedByUnreadableDeadlines: number;
  }> {
    const row = await this.db.queryOne<{
      waiting: number;
      oldest_waiting_ms: string | null;
      unknown_waits: number;
      blocked_by_unreadable_deadlines: number;
    }>(
      `SELECT count(*)::int AS waiting, max(${WAITING_MS})::text AS oldest_waiting_ms,
         (count(*) FILTER (WHERE ${WAIT_START} IS NULL))::int AS unknown_waits,
         (SELECT count(*)::int FROM organizations o
          WHERE o.status = 'deleted' AND ${HAS_UNREADABLE_SECRET_DEADLINE}) AS blocked_by_unreadable_deadlines
       FROM organizations o
       WHERE o.status = 'deleted' AND ${HOLDS_SECRETS} AND ${AWAITS_CUSTODY_WORK}`
    );
    // An aggregate always returns its one row. max() is null when no wait has a
    // readable start, which includes when none wait.
    if (!row) throw new Error("Missing deleted organization wait summary");
    return {
      waiting: row.waiting,
      oldestWaitingMs: row.oldest_waiting_ms === null ? null : Number(row.oldest_waiting_ms),
      unknownWaits: row.unknown_waits,
      blockedByUnreadableDeadlines: row.blocked_by_unreadable_deadlines,
    };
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
       AND provider IN ${SECRET_CONTAINER_PROVIDERS_SQL} AND status IN ${UNENDED}`,
    [organizationId]
  );
  const retiredDue = await tx.execute(
    `UPDATE provider_credentials SET secret_retention_expires_at = sdp_iso_now(),
       updated_at = sdp_iso_now()
     WHERE organization_id = ? AND source = 'stored' AND storage_backend = 'gcp_secret_manager'
       AND provider IN ${SECRET_CONTAINER_PROVIDERS_SQL} AND status = 'retired'
       AND sdp_try_parse_timestamp(secret_retention_expires_at) > clock_timestamp()`,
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
       AND provider NOT IN ${SECRET_CONTAINER_PROVIDERS_SQL} AND secret_version_ref IS NOT NULL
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
    `UPDATE fireblocks_csr_requests csr SET expires_at = sdp_iso_now()
     WHERE csr.organization_id = ? AND ${LIVE_CSR_KEY}`,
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
    privateChannelCredentials,
  };
}

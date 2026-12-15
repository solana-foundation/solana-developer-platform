import {
  BYOK_CUSTODY_PROVIDERS,
  CREDENTIAL_SECRET_CLEANUP_TRANSITIONS,
  CREDENTIAL_SECRET_INITIAL_CLEANUP_TRANSITIONS,
  type CredentialSecretInitialCleanup,
} from "@sdp/types/custody";
import type { DatabaseExecutor } from "@/db/client";
import { sqlLiteralList } from "@/db/postgres-utils";

/** Providers whose Credentials own a Secret Manager container this scan cleans up. */
export const SECRET_CONTAINER_PROVIDERS_SQL = `(${sqlLiteralList(BYOK_CUSTODY_PROVIDERS)})`;

export interface RetainedProviderCredentialSecretRow {
  id: string;
  organization_id: string;
  provider: string;
  status: string;
  secret_ref: string | null;
  secret_version_ref: string | null;
  secret_retention_expires_at: string | null;
}

interface ContainerCredential extends RetainedProviderCredentialSecretRow {
  unknown_write: boolean;
  initial_cleanup: CredentialSecretInitialCleanup;
}

export interface CredentialSecretContainerRow {
  id: string;
  provider: (typeof BYOK_CUSTODY_PROVIDERS)[number];
  organization_id: string;
  secret_ref: string;
}

const UNREFERENCED = `NOT EXISTS (
  SELECT 1 FROM custody_connections c
  WHERE c.provider_credential_id = pc.id AND c.status <> 'deactivated'
)`;
// Failed installation keeps its connection for replacement/history, but its
// rejected stored Credential is immutable and must no longer retain a payload.
const GCP_UNREFERENCED = `NOT EXISTS (
  SELECT 1 FROM custody_connections c
  WHERE c.provider_credential_id = pc.id AND c.status <> 'deactivated'
    AND NOT (pc.status = 'failed_validation' AND c.status = 'failed')
)`;
const RETENTION_INSTANT = "sdp_try_parse_timestamp(pc.secret_retention_expires_at)";
// A malformed retained deadline holds that credential while valid rows proceed.
const RETENTION_DUE = `(${RETENTION_INSTANT} IS NOT NULL AND (
  ${RETENTION_INSTANT} <= clock_timestamp()
  OR NOT EXISTS (SELECT 1 FROM provider_credentials child
    WHERE child.rotated_from_provider_credential_id = pc.id AND child.status = 'active')))`;
const GCP_TERMINAL = `(pc.status IN ('failed_validation', 'deactivated')
  OR (pc.status = 'retired' AND (pc.secret_retention_expires_at IS NULL OR ${RETENTION_DUE})))`;
// A cancelled write with no acknowledgement can land after an empty inventory.
// Its row keeps the whole shared container armed, even after a legacy absence
// decision. A late acknowledgement switches it to exact-version cleanup.
const UNKNOWN_WRITE = `pc.status = 'deactivated' AND pc.secret_version_ref IS NULL
  AND pc.last_failure_code = 'secret_creation_abandoned'`;
const INITIAL_WORK = `(${sqlLiteralList(CREDENTIAL_SECRET_INITIAL_CLEANUP_TRANSITIONS.none)})`;
const UNCONFIRMED = `pc.secret_cleanup_status IN (${sqlLiteralList(CREDENTIAL_SECRET_CLEANUP_TRANSITIONS.completed)})`;
const EXACT_CLEANUP = `pc.secret_version_ref IS NOT NULL AND ${UNCONFIRMED}
  AND ${GCP_TERMINAL} AND ${GCP_UNREFERENCED}`;
const COLUMNS = `pc.id, pc.organization_id, pc.provider, pc.status,
  pc.secret_ref, pc.secret_version_ref, pc.secret_retention_expires_at`;

function nextScanAt(now: Date): string {
  return new Date(now.getTime() + 5 * 60_000).toISOString();
}

export class ProviderCredentialSecretCleanupStore {
  constructor(private readonly db: DatabaseExecutor) {}

  async listDueContainers(now: Date, limit: number): Promise<CredentialSecretContainerRow[]> {
    // A rotation can create work on a child while its owner is idle. Filter
    // before LIMIT so settled owners never consume the cleanup budget.
    return this.db.queryMany(
      `SELECT id, provider, organization_id, secret_ref FROM provider_credentials owner
       WHERE provider IN ${SECRET_CONTAINER_PROVIDERS_SQL} AND source = 'stored'
         AND secret_ref IS NOT NULL AND secret_next_scan_at <= ?::timestamptz
         AND (owner.secret_initial_cleanup IN ${INITIAL_WORK} OR owner.secret_ref IN (
           SELECT pc.secret_ref FROM provider_credentials pc
           WHERE pc.secret_ref IS NOT NULL AND pc.provider IN ${SECRET_CONTAINER_PROVIDERS_SQL}
             AND (pc.status = 'creating' OR (${UNKNOWN_WRITE}) OR (${EXACT_CLEANUP}))
         ))
       ORDER BY secret_next_scan_at, id LIMIT ?`,
      [now.toISOString(), limit]
    );
  }

  async advanceContainerScan(owner: CredentialSecretContainerRow, now: Date): Promise<boolean> {
    const next = nextScanAt(now);
    return (
      (await this.db.execute(
        `UPDATE provider_credentials SET secret_next_scan_at = ?::timestamptz
       WHERE id = ? AND organization_id = ? AND secret_ref = ?
         AND provider IN ${SECRET_CONTAINER_PROVIDERS_SQL} AND source = 'stored'
         AND secret_next_scan_at <= ?::timestamptz`,
        [next, owner.id, owner.organization_id, owner.secret_ref, now.toISOString()]
      )) === 1
    );
  }

  async importLegacyConfirmations(owner: CredentialSecretContainerRow): Promise<void> {
    // The previous cleanup protocol recorded the outcome without a completion time.
    await this.db.execute(
      `UPDATE provider_credentials pc SET secret_cleanup_status = 'completed'
       WHERE pc.organization_id = ? AND pc.provider = ? AND pc.secret_ref = ?
         AND pc.secret_cleanup_outcome = 'confirmed_destroyed' AND ${UNCONFIRMED}`,
      [owner.organization_id, owner.provider, owner.secret_ref]
    );
  }

  async completeInitialCleanup(owner: CredentialSecretContainerRow, now: Date): Promise<void> {
    // An interrupted scan stays armed. A late worker cannot clear a newer claim.
    await this.db.execute(
      `UPDATE provider_credentials SET secret_initial_cleanup = 'none'
       WHERE id = ? AND organization_id = ? AND secret_ref = ?
         AND secret_next_scan_at = ?::timestamptz AND secret_initial_cleanup IN ${INITIAL_WORK}`,
      [owner.id, owner.organization_id, owner.secret_ref, nextScanAt(now)]
    );
  }

  async cancelStaleCreations(owner: CredentialSecretContainerRow): Promise<void> {
    // Two minutes permits cancellation; it does not prove GCP has stopped.
    await this.db.execute(
      `UPDATE provider_credentials pc SET status = 'deactivated',
         deactivated_at = sdp_iso_now(), last_failed_at = sdp_iso_now(),
         last_failure_code = 'secret_creation_abandoned',
         secret_retention_expires_at = sdp_iso_now(), updated_at = sdp_iso_now()
       WHERE pc.organization_id = ? AND pc.secret_ref = ? AND pc.provider IN ${SECRET_CONTAINER_PROVIDERS_SQL}
         AND pc.source = 'stored'
         AND pc.status = 'creating'
         AND sdp_try_parse_timestamp(pc.created_at) <= clock_timestamp() - interval '2 minutes'
         AND ${UNREFERENCED}`,
      [owner.organization_id, owner.secret_ref]
    );
  }

  async listContainerCredentials(secretRef: string): Promise<ContainerCredential[]> {
    // Deliberately includes every reference, not just active rows or the owner.
    return this.db.queryMany(
      `SELECT ${COLUMNS}, (${UNKNOWN_WRITE}) IS TRUE AS unknown_write,
              pc.secret_initial_cleanup AS initial_cleanup
       FROM provider_credentials pc WHERE secret_ref = ?`,
      [secretRef]
    );
  }

  async fireblocksKeyVersion(owner: CredentialSecretContainerRow): Promise<string> {
    const csr = await this.db.queryOne<{ key_version_ref: string }>(
      `SELECT key_version_ref FROM fireblocks_csr_requests
       WHERE organization_id = ? AND provider_credential_id = ? AND key_version_ref IS NOT NULL`,
      [owner.organization_id, owner.id]
    );
    if (!csr) throw new Error("Missing Fireblocks registration key");
    return csr.key_version_ref;
  }

  async listPendingDestructions(
    owner: CredentialSecretContainerRow,
    limit: number
  ): Promise<RetainedProviderCredentialSecretRow[]> {
    return this.db.queryMany(
      `SELECT ${COLUMNS} FROM provider_credentials pc
       WHERE pc.organization_id = ? AND pc.secret_ref = ? AND pc.provider IN ${SECRET_CONTAINER_PROVIDERS_SQL}
         AND pc.source = 'stored'
         AND ${EXACT_CLEANUP}
       ORDER BY pc.secret_retention_expires_at IS NULL, sdp_try_parse_timestamp(pc.updated_at), pc.id LIMIT ?`,
      [owner.organization_id, owner.secret_ref, limit]
    );
  }

  async fenceGcpCleanupCandidate(params: {
    id: string;
    expectedSecretVersionRef: string;
  }): Promise<RetainedProviderCredentialSecretRow | null> {
    return this.db.queryOne(
      `UPDATE provider_credentials pc SET updated_at = sdp_iso_now()
       WHERE pc.id = ? AND pc.provider IN ${SECRET_CONTAINER_PROVIDERS_SQL} AND pc.source = 'stored'
         AND pc.secret_ref IS NOT NULL AND pc.secret_version_ref = ?
         AND ${EXACT_CLEANUP}
         AND NOT EXISTS (SELECT 1 FROM provider_credentials other
           WHERE other.id <> pc.id
             AND regexp_replace(other.secret_version_ref, '^projects/[^/]+/', '') =
                 regexp_replace(pc.secret_version_ref, '^projects/[^/]+/', ''))
       RETURNING ${COLUMNS}`,
      [params.id, params.expectedSecretVersionRef]
    );
  }

  async completeExactCleanup(params: {
    id: string;
    expectedRetentionExpiresAt: string | null;
    expectedSecretVersionRef: string;
  }): Promise<boolean> {
    return (
      (await this.db.execute(
        `UPDATE provider_credentials pc SET secret_retention_expires_at = NULL,
         secret_cleanup_next_attempt_at = NULL, secret_cleanup_status = 'completed',
         secret_cleanup_completed_at = clock_timestamp(),
         updated_at = sdp_iso_now()
       WHERE pc.id = ? AND pc.provider IN ${SECRET_CONTAINER_PROVIDERS_SQL} AND pc.source = 'stored'
         AND pc.secret_ref IS NOT NULL AND pc.secret_version_ref = ?
         AND pc.secret_retention_expires_at IS NOT DISTINCT FROM ? AND ${EXACT_CLEANUP}`,
        [params.id, params.expectedSecretVersionRef, params.expectedRetentionExpiresAt]
      )) === 1
    );
  }

  async recordAcknowledgedGcpVersion(params: {
    id: string;
    secretRef: string;
    secretVersionRef: string;
  }): Promise<void> {
    // Only the writer's exact acknowledgement can bind a version to an attempt.
    // Clear legacy absence fields when late positive evidence disproves them;
    // existing observations remain historical, not a parallel cleanup protocol.
    const changed = await this.db.execute(
      `UPDATE provider_credentials SET
         secret_retention_expires_at = CASE WHEN secret_version_ref IS NULL
           THEN COALESCE(secret_retention_expires_at, sdp_iso_now()) ELSE secret_retention_expires_at END,
         secret_cleanup_outcome = CASE WHEN secret_version_ref IS NULL THEN NULL ELSE secret_cleanup_outcome END,
         secret_cleanup_absent_since = CASE WHEN secret_version_ref IS NULL THEN NULL ELSE secret_cleanup_absent_since END,
         secret_version_ref = COALESCE(secret_version_ref, ?), updated_at = sdp_iso_now()
       WHERE id = ? AND secret_ref = ? AND provider IN ${SECRET_CONTAINER_PROVIDERS_SQL} AND source = 'stored'
         AND status = 'deactivated'
         AND last_failure_code = 'secret_creation_abandoned'
         AND (secret_version_ref IS NULL OR secret_version_ref = ?)`,
      [params.secretVersionRef, params.id, params.secretRef, params.secretVersionRef]
    );
    if (changed !== 1)
      throw new Error("Abandoned Credential changed while recording its acknowledged version");
  }
}

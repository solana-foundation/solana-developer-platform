import {
  FIREBLOCKS_CSR_OPEN_STATUSES,
  FIREBLOCKS_CSR_TRANSITIONS,
  type FireblocksCsrStatus,
} from "@sdp/types/custody";
import type { DatabaseExecutor } from "@/db/client";
import { sqlLiteralList } from "@/db/postgres-utils";
import { internalError } from "@/lib/errors";

export interface FireblocksCsrScope {
  organizationId: string;
  projectId: string;
}
export interface FireblocksCsrPublicRow {
  id: string;
  csr_pem: string;
  expires_at: string;
  provider_credential_id: string;
}
export interface FireblocksCsrAttemptRow {
  id: string;
  status: FireblocksCsrStatus;
  csr_pem: string | null;
  expires_at: string;
  provider_credential_id: string;
  expired: boolean;
}
export interface FireblocksCsrKeyRow {
  id: string;
  provider_credential_id: string;
  key_version_ref: string;
}
export interface ExpiredFireblocksCsrRow {
  id: string;
  organization_id: string;
  provider_credential_id: string;
  registered: boolean;
}

const OPEN = `status IN (${sqlLiteralList(FIREBLOCKS_CSR_OPEN_STATUSES)})`;
const OPEN_CSR = `csr.status IN (${sqlLiteralList(FIREBLOCKS_CSR_OPEN_STATUSES)})`;
const ACTIVATES_FROM = `status IN (${sqlLiteralList(FIREBLOCKS_CSR_TRANSITIONS.active)})`;
const ARCHIVES_FROM = `status IN (${sqlLiteralList(FIREBLOCKS_CSR_TRANSITIONS.archived)})`;
const NAMED = "provider_credential_id IS NOT NULL";
const NAMED_CSR = "csr.provider_credential_id IS NOT NULL";
const UNEXPIRED = "sdp_try_parse_timestamp(expires_at) > clock_timestamp()";
const CLEANUP_CUTOFF = "now() - interval '1 hour'";
const ATTEMPT_COLUMNS = `id, status, csr_pem, expires_at, provider_credential_id,
  (${UNEXPIRED}) IS NOT TRUE AS expired`;

/** Tenant/project-scoped CSR staging; callers retain the surrounding transaction. */
export class FireblocksCsrRepository {
  constructor(private readonly db: DatabaseExecutor) {}

  getPending(scope: FireblocksCsrScope): Promise<FireblocksCsrPublicRow | null> {
    return this.db.queryOne<FireblocksCsrPublicRow>(
      `SELECT id, csr_pem, expires_at, provider_credential_id FROM fireblocks_csr_requests
       WHERE organization_id = ? AND project_id = ? AND status = 'active' AND ${NAMED}
         AND claim_fingerprint IS NULL AND ${UNEXPIRED}
       ORDER BY created_at DESC LIMIT 1`,
      [scope.organizationId, scope.projectId]
    );
  }

  getAttempt(scope: FireblocksCsrScope, key: string): Promise<FireblocksCsrAttemptRow | null> {
    return this.db.queryOne<FireblocksCsrAttemptRow>(
      `SELECT ${ATTEMPT_COLUMNS} FROM fireblocks_csr_requests
       WHERE organization_id = ? AND project_id = ? AND idempotency_key = ? AND ${NAMED}`,
      [scope.organizationId, scope.projectId, key]
    );
  }

  async countOpen(scope: FireblocksCsrScope): Promise<number> {
    const row = await this.db.queryOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM fireblocks_csr_requests
       WHERE organization_id = ? AND project_id = ? AND ${OPEN} AND ${NAMED}
         AND ${UNEXPIRED}`,
      [scope.organizationId, scope.projectId]
    );
    if (!row) throw internalError("Could not count pending Fireblocks registrations");
    return Number(row.count);
  }

  reserve(
    scope: FireblocksCsrScope,
    input: { id: string; idempotencyKey: string; providerCredentialId: string; userId: string }
  ): Promise<FireblocksCsrAttemptRow | null> {
    return this.db.queryOne<FireblocksCsrAttemptRow>(
      `INSERT INTO fireblocks_csr_requests
       (id, status, organization_id, project_id, idempotency_key, provider_credential_id,
        created_by, expires_at)
       VALUES (?, 'generating', ?, ?, ?, ?, ?, sdp_format_timestamp(now() + interval '168 hours'))
       RETURNING ${ATTEMPT_COLUMNS}`,
      [
        input.id,
        scope.organizationId,
        scope.projectId,
        input.idempotencyKey,
        input.providerCredentialId,
        input.userId,
      ]
    );
  }

  activate(
    scope: FireblocksCsrScope,
    id: string,
    generated: { csrPem: string; keyVersionRef: string }
  ): Promise<FireblocksCsrPublicRow | null> {
    return this.db.queryOne<FireblocksCsrPublicRow>(
      `UPDATE fireblocks_csr_requests SET status = 'active', csr_pem = ?, key_version_ref = ?
       WHERE id = ? AND organization_id = ? AND project_id = ? AND ${ACTIVATES_FROM}
         AND ${UNEXPIRED}
       RETURNING id, csr_pem, expires_at, provider_credential_id`,
      [generated.csrPem, generated.keyVersionRef, id, scope.organizationId, scope.projectId]
    );
  }

  async abandon(scope: FireblocksCsrScope, id: string): Promise<void> {
    await this.db.execute(
      `UPDATE fireblocks_csr_requests SET status = 'archived'
       WHERE id = ? AND organization_id = ? AND project_id = ? AND status = 'generating'`,
      [id, scope.organizationId, scope.projectId]
    );
  }

  claimForRegistration(
    scope: FireblocksCsrScope,
    id: string,
    fingerprint: string
  ): Promise<FireblocksCsrKeyRow | null> {
    return this.db.queryOne<FireblocksCsrKeyRow>(
      `UPDATE fireblocks_csr_requests SET claim_fingerprint = ?
       WHERE id = ? AND organization_id = ? AND project_id = ?
         AND status = 'active' AND ${NAMED} AND ${UNEXPIRED}
         AND (claim_fingerprint IS NULL OR claim_fingerprint = ?)
       RETURNING id, provider_credential_id, key_version_ref`,
      [fingerprint, id, scope.organizationId, scope.projectId, fingerprint]
    );
  }

  getForDiscovery(scope: FireblocksCsrScope, id: string): Promise<FireblocksCsrKeyRow | null> {
    return this.db.queryOne<FireblocksCsrKeyRow>(
      `SELECT id, provider_credential_id, key_version_ref FROM fireblocks_csr_requests
       WHERE id = ? AND organization_id = ? AND project_id = ?
         AND status = 'active' AND ${NAMED} AND claim_fingerprint IS NULL
         AND ${UNEXPIRED}`,
      [id, scope.organizationId, scope.projectId]
    );
  }

  async retire(scope: FireblocksCsrScope, id: string, credentialId: string): Promise<void> {
    await this.db.execute(
      `UPDATE fireblocks_csr_requests SET status = 'archived', consumed_at = sdp_iso_now()
       WHERE id = ? AND organization_id = ? AND project_id = ? AND status = 'active'
         AND provider_credential_id = ?
         AND EXISTS (SELECT 1 FROM provider_credentials WHERE id = ? AND organization_id = ?
           AND secret_version_ref IS NOT NULL)`,
      [id, scope.organizationId, scope.projectId, credentialId, credentialId, scope.organizationId]
    );
  }

  /** System worker only: bounded expiration cleanup across tenants. */
  listExpired(limit: number): Promise<ExpiredFireblocksCsrRow[]> {
    // The widened date bound screens newer rows despite stored offsets. The
    // parsed instant controls when cleanup may destroy a key.
    return this.db.queryMany<ExpiredFireblocksCsrRow>(
      `SELECT csr.id, csr.organization_id, csr.provider_credential_id,
              EXISTS (SELECT 1 FROM provider_credentials pc
                WHERE pc.id = csr.provider_credential_id) AS registered
       FROM fireblocks_csr_requests csr
       WHERE ${OPEN_CSR} AND ${NAMED_CSR}
         AND csr.expires_at < left(sdp_format_timestamp(${CLEANUP_CUTOFF} + interval '48 hours'), 10)
         AND sdp_try_parse_timestamp(csr.expires_at) <= ${CLEANUP_CUTOFF}
       ORDER BY sdp_try_parse_timestamp(csr.expires_at), csr.id LIMIT ?`,
      [limit]
    );
  }

  async archiveExpired(id: string): Promise<void> {
    await this.db.execute(
      `UPDATE fireblocks_csr_requests SET status = 'archived'
       WHERE id = ? AND ${ARCHIVES_FROM}
         AND sdp_try_parse_timestamp(expires_at) <= ${CLEANUP_CUTOFF}`,
      [id]
    );
  }
}

import type { DatabaseExecutor } from "@/db/client";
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

const KEYED = "provider_credential_id IS NOT NULL AND key_version_ref IS NOT NULL";
const KEYED_CSR = "csr.provider_credential_id IS NOT NULL AND csr.key_version_ref IS NOT NULL";

/** Tenant/project-scoped CSR staging; callers retain the surrounding transaction. */
export class FireblocksCsrRepository {
  constructor(private readonly db: DatabaseExecutor) {}

  getPending(scope: FireblocksCsrScope): Promise<FireblocksCsrPublicRow | null> {
    return this.db.queryOne<FireblocksCsrPublicRow>(
      `SELECT id, csr_pem, expires_at, provider_credential_id FROM fireblocks_csr_requests
       WHERE organization_id = ? AND project_id = ? AND status = 'active' AND ${KEYED}
         AND claim_fingerprint IS NULL AND expires_at > sdp_iso_now()
       ORDER BY created_at DESC LIMIT 1`,
      [scope.organizationId, scope.projectId]
    );
  }

  getByIdempotencyKey(
    scope: FireblocksCsrScope,
    key: string
  ): Promise<FireblocksCsrPublicRow | null> {
    return this.db.queryOne<FireblocksCsrPublicRow>(
      `SELECT id, csr_pem, expires_at, provider_credential_id FROM fireblocks_csr_requests
       WHERE organization_id = ? AND project_id = ? AND idempotency_key = ? AND ${KEYED}`,
      [scope.organizationId, scope.projectId, key]
    );
  }

  async countPending(scope: FireblocksCsrScope): Promise<number> {
    const row = await this.db.queryOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM fireblocks_csr_requests
       WHERE organization_id = ? AND project_id = ? AND status = 'active' AND ${KEYED}
         AND expires_at > sdp_iso_now()`,
      [scope.organizationId, scope.projectId]
    );
    if (!row) throw internalError("Could not count pending Fireblocks registrations");
    return Number(row.count);
  }

  create(
    scope: FireblocksCsrScope,
    input: {
      id: string;
      idempotencyKey: string;
      csrPem: string;
      providerCredentialId: string;
      keyVersionRef: string;
      userId: string;
    }
  ): Promise<FireblocksCsrPublicRow | null> {
    return this.db.queryOne<FireblocksCsrPublicRow>(
      `INSERT INTO fireblocks_csr_requests
       (id, organization_id, project_id, idempotency_key, csr_pem, provider_credential_id,
        key_version_ref, created_by, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, to_char(timezone('UTC', now()) + interval '7 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
       RETURNING id, csr_pem, expires_at, provider_credential_id`,
      [
        input.id,
        scope.organizationId,
        scope.projectId,
        input.idempotencyKey,
        input.csrPem,
        input.providerCredentialId,
        input.keyVersionRef,
        input.userId,
      ]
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
         AND status = 'active' AND ${KEYED} AND expires_at > sdp_iso_now()
         AND (claim_fingerprint IS NULL OR claim_fingerprint = ?)
       RETURNING id, provider_credential_id, key_version_ref`,
      [fingerprint, id, scope.organizationId, scope.projectId, fingerprint]
    );
  }

  getForDiscovery(scope: FireblocksCsrScope, id: string): Promise<FireblocksCsrKeyRow | null> {
    return this.db.queryOne<FireblocksCsrKeyRow>(
      `SELECT id, provider_credential_id, key_version_ref FROM fireblocks_csr_requests
       WHERE id = ? AND organization_id = ? AND project_id = ?
         AND status = 'active' AND ${KEYED} AND claim_fingerprint IS NULL
         AND expires_at > sdp_iso_now()`,
      [id, scope.organizationId, scope.projectId]
    );
  }

  async retire(scope: FireblocksCsrScope, id: string, credentialId: string): Promise<void> {
    await this.db.execute(
      `UPDATE fireblocks_csr_requests SET status = 'archived', consumed_at = sdp_iso_now()
       WHERE id = ? AND organization_id = ? AND project_id = ? AND status = 'active'
         AND ${KEYED} AND provider_credential_id = ?
         AND EXISTS (SELECT 1 FROM provider_credentials WHERE id = ? AND organization_id = ?
           AND secret_version_ref IS NOT NULL)`,
      [id, scope.organizationId, scope.projectId, credentialId, credentialId, scope.organizationId]
    );
  }

  /** System worker only: bounded expiration cleanup across tenants. */
  listExpired(limit: number): Promise<ExpiredFireblocksCsrRow[]> {
    return this.db.queryMany<ExpiredFireblocksCsrRow>(
      `SELECT csr.id, csr.organization_id, csr.provider_credential_id,
              EXISTS (SELECT 1 FROM provider_credentials pc
                WHERE pc.id = csr.provider_credential_id) AS registered
       FROM fireblocks_csr_requests csr
       WHERE csr.status = 'active' AND ${KEYED_CSR}
         AND csr.expires_at <= to_char(timezone('UTC', now()) - interval '1 hour', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
       ORDER BY csr.expires_at LIMIT ?`,
      [limit]
    );
  }

  async archiveExpired(id: string): Promise<void> {
    await this.db.execute(
      `UPDATE fireblocks_csr_requests SET status = 'archived'
       WHERE id = ? AND status = 'active' AND ${KEYED} AND expires_at <= sdp_iso_now()`,
      [id]
    );
  }
}

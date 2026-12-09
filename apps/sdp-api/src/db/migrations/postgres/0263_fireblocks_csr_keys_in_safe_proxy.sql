-- sdp:migration-locks: blocking
-- A Fireblocks CSR's signing key is generated and kept by Safe Proxy. A CSR row
-- names the provider credential id whose secret holds the key and the exact
-- version holding it. A row without both is read as absent.
--
-- Blocking: the table holds a few rows per project and carries no traffic yet,
-- so its indexes are built under the table lock.

SET LOCAL lock_timeout = '5s';

ALTER TABLE fireblocks_csr_requests
    ADD COLUMN provider_credential_id TEXT,
    ADD COLUMN key_version_ref TEXT;

CREATE UNIQUE INDEX idx_fireblocks_csr_provider_credential
    ON fireblocks_csr_requests (provider_credential_id);

CREATE INDEX idx_fireblocks_csr_active
    ON fireblocks_csr_requests (organization_id, project_id, created_at DESC)
    WHERE status = 'active'
      AND provider_credential_id IS NOT NULL
      AND key_version_ref IS NOT NULL;

CREATE INDEX idx_fireblocks_csr_active_expiry
    ON fireblocks_csr_requests (expires_at)
    WHERE status = 'active'
      AND provider_credential_id IS NOT NULL
      AND key_version_ref IS NOT NULL;

-- sdp:migration-locks: blocking
-- A Fireblocks CSR's signing key is generated and kept by Safe Proxy. A CSR row
-- is reserved as `generating`, naming the provider credential id whose secret
-- will hold the key, before Safe Proxy generates it; it becomes `active` with
-- the CSR and the exact version holding the key.
--
-- Blocking: the table holds a few rows per project and carries no traffic yet,
-- so its constraint and indexes are built under the table lock.

SET LOCAL lock_timeout = '5s';

ALTER TABLE fireblocks_csr_requests
    ADD COLUMN provider_credential_id TEXT,
    ADD COLUMN key_version_ref TEXT,
    ALTER COLUMN csr_pem DROP NOT NULL,
    DROP CONSTRAINT fireblocks_csr_requests_status_check,
    ADD CONSTRAINT fireblocks_csr_requests_status_check
        CHECK (status IN ('generating', 'active', 'archived'));

CREATE UNIQUE INDEX idx_fireblocks_csr_provider_credential
    ON fireblocks_csr_requests (provider_credential_id);

CREATE INDEX idx_fireblocks_csr_open
    ON fireblocks_csr_requests (organization_id, project_id, created_at DESC)
    WHERE status IN ('generating', 'active') AND provider_credential_id IS NOT NULL;

CREATE INDEX idx_fireblocks_csr_open_expiry
    ON fireblocks_csr_requests (expires_at)
    WHERE status IN ('generating', 'active') AND provider_credential_id IS NOT NULL;

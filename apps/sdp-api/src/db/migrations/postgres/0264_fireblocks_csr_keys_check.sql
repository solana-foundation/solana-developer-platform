-- sdp:migration-compat: breaking
-- sdp:migration-locks: blocking
-- No CSR row holds key material, and an active CSR names the provider credential
-- id and key version Safe Proxy keeps its signing key under.
--
-- A CSR still holding an encrypted key, or active without both names, is
-- archived and its key erased: its registration starts again from a new CSR.
--
-- Breaking: ships after every image that writes encrypted CSR keys has drained.
-- Blocking: the table holds a few rows per project and carries no traffic yet,
-- so the check is validated as it is added.

SET LOCAL lock_timeout = '5s';

UPDATE fireblocks_csr_requests
   SET status = 'archived',
       encrypted_private_key = NULL
 WHERE encrypted_private_key IS NOT NULL
    OR (status = 'active' AND (provider_credential_id IS NULL OR key_version_ref IS NULL));

ALTER TABLE fireblocks_csr_requests
    ADD CONSTRAINT fireblocks_csr_requests_key_check
        CHECK (
            encrypted_private_key IS NULL
            AND (
                status <> 'active'
                OR (provider_credential_id IS NOT NULL AND key_version_ref IS NOT NULL)
            )
        );

DROP INDEX idx_fireblocks_csr_pending;
DROP INDEX idx_fireblocks_csr_expiry;

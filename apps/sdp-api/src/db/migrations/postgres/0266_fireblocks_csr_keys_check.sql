-- sdp:migration-compat: breaking
-- sdp:migration-locks: blocking
-- No CSR row holds key material, and each status names what it must: a
-- `generating` row names the provider credential id its key will be kept under
-- and nothing more; an `active` row also names the key's version and holds the
-- CSR.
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
            AND CASE status
                WHEN 'generating' THEN provider_credential_id IS NOT NULL
                    AND key_version_ref IS NULL
                    AND csr_pem IS NULL
                WHEN 'active' THEN provider_credential_id IS NOT NULL
                    AND key_version_ref IS NOT NULL
                    AND csr_pem IS NOT NULL
                ELSE true
            END
        );

DROP INDEX idx_fireblocks_csr_pending;
DROP INDEX idx_fireblocks_csr_expiry;

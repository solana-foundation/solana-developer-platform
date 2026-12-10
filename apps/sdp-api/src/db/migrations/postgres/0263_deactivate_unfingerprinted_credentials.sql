-- sdp:migration-compat: breaking
-- sdp:migration-locks: blocking
-- After this migration every live Privy and Fireblocks credential holds a
-- credential fingerprint, and every Fireblocks Connection that is not
-- deactivated holds its vault. The migration never fails on existing rows.
--
-- 1. A Fireblocks Connection still without a vault is filled from its current
--    credential's recorded primary vault.
-- 2. A Privy or Fireblocks credential stored before 0262 has no fingerprint, and
--    none can be computed here. Each one still creating, pending or active is
--    deactivated, with every Connection over it that is pending, checking,
--    active or failed, whatever wallets or provider account it holds. A
--    Fireblocks Connection still without a vault after step 1 is deactivated
--    the same way. A Connection whose check was running records its outcome as
--    unknown. Wallet rows are left as they are.
-- 3. A retired one that could still be rolled back to no longer can: its rollback
--    window ends now.
-- 4. Credentials that hold a fingerprint, and their Connections, are otherwise
--    untouched. From here a Privy or Fireblocks credential that is creating,
--    pending or active must hold its fingerprint, and no other provider's
--    credential holds one. A Fireblocks Connection that is not deactivated must
--    hold its vault, and no other provider's Connection holds one.
--
-- Breaking: rewrites credential and Connection status, so it ships after the
-- image that writes credential fingerprints serves. Blocking: these tables hold
-- a few rows per project and carry no traffic yet, so the Connection and wallet
-- tables are locked against writes for the whole migration, and both checks are
-- validated as they are added.

SET LOCAL lock_timeout = '5s';

LOCK TABLE custody_connections, custody_wallets IN SHARE ROW EXCLUSIVE MODE;

UPDATE custody_connections connection
   SET fireblocks_vault_account_id = credential.display_metadata ->> 'primaryVaultId'
  FROM provider_credentials credential
 WHERE credential.id = connection.provider_credential_id
   AND connection.provider = 'fireblocks'
   AND connection.fireblocks_vault_account_id IS NULL;

UPDATE custody_connections connection
   SET status = 'deactivated',
       last_check_status = CASE
           WHEN connection.status = 'checking' AND connection.last_check_status = 'running'
               THEN 'retry_unknown'
           ELSE connection.last_check_status
       END,
       last_check_failure_code = CASE
           WHEN connection.status = 'checking' AND connection.last_check_status = 'running'
               THEN 'provider_response_unknown'
           ELSE connection.last_check_failure_code
       END,
       deactivated_at = sdp_iso_now(),
       updated_at = sdp_iso_now()
  FROM provider_credentials credential
 WHERE credential.id = connection.provider_credential_id
   AND connection.status IN ('pending', 'checking', 'active', 'failed')
   AND (
       (credential.provider IN ('privy', 'fireblocks')
        AND credential.status IN ('creating', 'pending', 'active')
        AND credential.credential_fingerprint IS NULL)
       OR (connection.provider = 'fireblocks'
           AND connection.fireblocks_vault_account_id IS NULL)
   );

UPDATE provider_credentials
   SET status = 'deactivated',
       last_failed_at = sdp_iso_now(),
       last_failure_code = 'secret_creation_abandoned',
       secret_retention_expires_at = sdp_iso_now(),
       deactivated_at = sdp_iso_now(),
       updated_at = sdp_iso_now()
 WHERE provider IN ('privy', 'fireblocks')
   AND status = 'creating'
   AND credential_fingerprint IS NULL;

UPDATE provider_credentials
   SET status = 'deactivated',
       encrypted_secret_payload =
           CASE WHEN storage_backend = 'encrypted_db' THEN NULL
                ELSE encrypted_secret_payload END,
       secret_retention_expires_at =
           CASE WHEN storage_backend = 'gcp_secret_manager' THEN sdp_iso_now()
                ELSE secret_retention_expires_at END,
       deactivated_at = sdp_iso_now(),
       updated_at = sdp_iso_now()
 WHERE provider IN ('privy', 'fireblocks')
   AND status IN ('pending', 'active')
   AND credential_fingerprint IS NULL;

UPDATE provider_credentials
   SET secret_retention_expires_at = sdp_iso_now(),
       updated_at = sdp_iso_now()
 WHERE provider IN ('privy', 'fireblocks')
   AND status = 'retired'
   AND credential_fingerprint IS NULL
   AND secret_retention_expires_at IS NOT NULL;

ALTER TABLE custody_connections
    ADD CONSTRAINT custody_connections_fireblocks_vault_check
        CHECK (
            CASE WHEN provider = 'fireblocks'
                 THEN status = 'deactivated' OR fireblocks_vault_account_id IS NOT NULL
                 ELSE fireblocks_vault_account_id IS NULL
            END
        );

ALTER TABLE provider_credentials
    ADD CONSTRAINT provider_credentials_credential_fingerprint_check
        CHECK (
            CASE WHEN provider IN ('privy', 'fireblocks')
                 THEN status IN ('failed_validation', 'retired', 'deactivated')
                      OR credential_fingerprint IS NOT NULL
                 ELSE credential_fingerprint IS NULL
            END
        );

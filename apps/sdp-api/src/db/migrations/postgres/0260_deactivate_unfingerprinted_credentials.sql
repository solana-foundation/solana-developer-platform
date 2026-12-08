-- sdp:migration-compat: breaking
-- sdp:migration-locks: blocking
-- A Privy or Fireblocks credential stored before 0259 has no credential
-- fingerprint, and none can be computed here, so each one still creating,
-- pending or active with no fingerprint is deactivated, with its Connections,
-- through the same transitions the API makes: an active or failed Connection
-- with no active wallet, or a pending or checking one that reserved no account
-- and owns no wallet. Credentials that hold a fingerprint, and their
-- Connections, are untouched. Wallet rows are left as they are. A Connection
-- those transitions cannot deactivate fails the migration. Then a Privy or
-- Fireblocks credential that is creating, pending or active must hold its
-- fingerprint, and no other provider's credential holds one.
--
-- Breaking: rewrites credential and Connection status, so it ships after the
-- image that writes credential fingerprints serves. Blocking: both tables hold
-- a few rows per project and carry no traffic yet, so the deactivations and the
-- check's validation run inside the locks the updates take.

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
          FROM custody_connections connection
          JOIN provider_credentials credential
            ON credential.id = connection.provider_credential_id
         WHERE credential.provider IN ('privy', 'fireblocks')
           AND credential.status IN ('creating', 'pending', 'active')
           AND credential.credential_fingerprint IS NULL
           AND (
               (connection.status IN ('active', 'failed') AND EXISTS (
                   SELECT 1 FROM custody_wallets wallet
                    WHERE wallet.custody_connection_id = connection.id
                      AND wallet.status = 'active'
               ))
               OR (connection.status IN ('pending', 'checking') AND (
                   connection.provider_account_fingerprint IS NOT NULL
                   OR connection.activated_at IS NOT NULL
                   OR EXISTS (
                       SELECT 1 FROM custody_wallets owned
                        WHERE owned.custody_connection_id = connection.id
                   )
               ))
           )
    ) THEN
        RAISE EXCEPTION 'A Connection whose credential has no fingerprint cannot be deactivated';
    END IF;
END
$$;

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
   AND credential.provider IN ('privy', 'fireblocks')
   AND credential.status IN ('creating', 'pending', 'active')
   AND credential.credential_fingerprint IS NULL
   AND connection.status IN ('pending', 'checking', 'active', 'failed');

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

ALTER TABLE provider_credentials
    ADD CONSTRAINT provider_credentials_credential_fingerprint_check
        CHECK (
            CASE WHEN provider IN ('privy', 'fireblocks')
                 THEN status IN ('failed_validation', 'retired', 'deactivated')
                      OR credential_fingerprint IS NOT NULL
                 ELSE credential_fingerprint IS NULL
            END
        ) NOT VALID;

ALTER TABLE provider_credentials
    VALIDATE CONSTRAINT provider_credentials_credential_fingerprint_check;

-- sdp:migration-locks: blocking
-- The API no longer reads a stored credential to learn which provider account it
-- names: a Fireblocks Connection holds its vault, and a Privy credential row holds
-- its account fingerprint, computed from the submitted fields before they are
-- stored.
--
-- 1. custody_connections.fireblocks_vault_account_id is added and every Fireblocks
--    Connection is filled from its credential's recorded primary vault. The
--    column is set exactly for Fireblocks Connections; a Fireblocks row the fill
--    leaves empty fails the migration.
-- 2. provider_credentials.provider_account_fingerprint is added. No existing
--    Privy credential has one and none can be computed here, so every Privy
--    credential still creating, pending or active is deactivated, with its
--    Connections, through the same transitions the API makes: an active or
--    failed Connection with no active wallet, or a pending or checking one that
--    reserved no account and owns no wallet. Wallet rows are left as they are.
--    A Connection those transitions cannot deactivate fails the migration.
-- 3. A Privy credential that is creating, pending or active must hold its
--    fingerprint; no other provider's credential holds one.
--
-- Blocking: custody_connections and provider_credentials hold a few rows per
-- project and carry no traffic yet, so the fills, deactivations and the checks'
-- validation run inside the locks the column adds take.

SET LOCAL lock_timeout = '5s';

ALTER TABLE custody_connections
    ADD COLUMN fireblocks_vault_account_id TEXT;

UPDATE custody_connections connection
   SET fireblocks_vault_account_id = credential.display_metadata ->> 'primaryVaultId'
  FROM provider_credentials credential
 WHERE credential.id = connection.provider_credential_id
   AND connection.provider = 'fireblocks';

ALTER TABLE custody_connections
    ADD CONSTRAINT custody_connections_fireblocks_vault_check
        CHECK ((provider = 'fireblocks') = (fireblocks_vault_account_id IS NOT NULL)) NOT VALID;

ALTER TABLE custody_connections
    VALIDATE CONSTRAINT custody_connections_fireblocks_vault_check;

ALTER TABLE provider_credentials
    ADD COLUMN provider_account_fingerprint TEXT;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
          FROM custody_connections connection
          JOIN provider_credentials credential
            ON credential.id = connection.provider_credential_id
         WHERE credential.provider = 'privy'
           AND credential.status IN ('creating', 'pending', 'active')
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
        RAISE EXCEPTION 'A Privy Connection without a recorded account cannot be deactivated';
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
   AND credential.provider = 'privy'
   AND credential.status IN ('creating', 'pending', 'active')
   AND connection.status IN ('pending', 'checking', 'active', 'failed');

UPDATE provider_credentials
   SET status = 'deactivated',
       last_failed_at = sdp_iso_now(),
       last_failure_code = 'secret_creation_abandoned',
       secret_retention_expires_at = sdp_iso_now(),
       deactivated_at = sdp_iso_now(),
       updated_at = sdp_iso_now()
 WHERE provider = 'privy'
   AND status = 'creating';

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
 WHERE provider = 'privy'
   AND status IN ('pending', 'active');

ALTER TABLE provider_credentials
    ADD CONSTRAINT provider_credentials_account_fingerprint_check
        CHECK (
            CASE WHEN provider = 'privy'
                 THEN status IN ('failed_validation', 'retired', 'deactivated')
                      OR provider_account_fingerprint IS NOT NULL
                 ELSE provider_account_fingerprint IS NULL
            END
        ) NOT VALID;

ALTER TABLE provider_credentials
    VALIDATE CONSTRAINT provider_credentials_account_fingerprint_check;

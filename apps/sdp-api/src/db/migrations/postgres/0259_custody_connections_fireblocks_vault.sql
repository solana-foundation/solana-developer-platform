-- sdp:migration-locks: blocking
-- A Fireblocks Connection holds the vault its credential is checked against, so
-- the API no longer reads it from the stored credential.
--
-- 1. custody_connections.fireblocks_vault_account_id is added.
-- 2. Every Fireblocks Connection is filled from its credential's recorded
--    primary vault.
-- 3. The column is set exactly for Fireblocks Connections. A Fireblocks row the
--    fill leaves empty fails the migration rather than leaving a Connection
--    without its vault.
--
-- Blocking: custody_connections holds a few rows per project and carries no
-- traffic yet, so the fill and the check's validation run inside the lock the
-- column add takes.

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

-- sdp:migration-locks: blocking
-- The API no longer reads a stored credential to learn what it authenticates as
-- or which provider account it names: a Fireblocks Connection holds its vault,
-- and every Privy and Fireblocks credential row holds a fingerprint of what it
-- authenticates as (the Privy app or the Fireblocks API user), computed from the
-- submitted fields before they are stored.
--
-- 1. custody_connections.fireblocks_vault_account_id is added and every Fireblocks
--    Connection is filled from its credential's recorded primary vault. The
--    column is set exactly for Fireblocks Connections; a Fireblocks row the fill
--    leaves empty fails the migration.
-- 2. provider_credentials.credential_fingerprint is added. 0260 deactivates the
--    existing live credentials that have none and makes it required.
--
-- Blocking: custody_connections holds a few rows per project and carries no
-- traffic yet, so the fill and the vault check's validation run inside the lock
-- the column add takes.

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
    ADD COLUMN credential_fingerprint TEXT;

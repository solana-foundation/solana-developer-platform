-- sdp:migration-compat: breaking
-- sdp:migration-locks: blocking
-- Custody configs are gone: a Managed wallet carries its own organization,
-- project, provider and environment (0251), and no code reads or writes
-- custody_configs or custody_wallets.custody_config_id any more.
--
-- 1. Managed wallets the previous image created under a config that is not
--    active, or for `local`, become inactive, as 0251 did for older rows.
-- 2. Any wallet row still missing its scope is filled from its config or
--    Connection, then the four scope columns become NOT NULL. A row neither
--    can fill fails the migration rather than leaving a wallet without scope.
-- 3. The insert trigger that filled the scope for the previous image goes.
-- 4. No function may still name custody_configs: function bodies are not
--    dependencies, so DROP TABLE would not refuse them.
-- 5. custody_wallets.custody_config_id (with its foreign key and indexes) and
--    custody_configs are dropped. A wallet is Managed exactly when it has no
--    Connection.
--
-- Breaking: drops a table and a column. Blocking: custody_wallets and
-- custody_configs hold a few rows per project and carry no traffic yet, so
-- the fill, NOT NULL checks and drops run inside one ACCESS EXCLUSIVE lock.

SET LOCAL lock_timeout = '5s';

LOCK TABLE projects, custody_configs, custody_connections, custody_wallets
    IN ACCESS EXCLUSIVE MODE;

UPDATE custody_wallets wallet
   SET status = 'inactive',
       updated_at = sdp_iso_now()
  FROM custody_configs config
 WHERE config.id = wallet.custody_config_id
   AND wallet.status = 'active'
   AND (config.status <> 'active' OR config.provider = 'local');

UPDATE custody_wallets wallet
   SET organization_id = config.organization_id,
       project_id = config.project_id,
       provider = config.provider,
       environment = config.project_environment
  FROM custody_configs config
 WHERE config.id = wallet.custody_config_id
   AND wallet.organization_id IS NULL;

UPDATE custody_wallets wallet
   SET organization_id = connection.organization_id,
       project_id = connection.project_id,
       provider = connection.provider,
       environment = project.environment
  FROM custody_connections connection
  JOIN projects project ON project.id = connection.project_id
 WHERE connection.id = wallet.custody_connection_id
   AND wallet.organization_id IS NULL;

DROP TRIGGER custody_wallets_fill_scope ON custody_wallets;
DROP FUNCTION sdp_custody_wallet_fill_scope();

DO $$
DECLARE
    remaining TEXT;
BEGIN
    SELECT string_agg(p.proname, ', ' ORDER BY p.proname)
      INTO remaining
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.prosrc ILIKE '%custody_config%';

    IF remaining IS NOT NULL THEN
        RAISE EXCEPTION 'functions still name custody configs: %', remaining;
    END IF;
END;
$$;

ALTER TABLE custody_wallets
    ALTER COLUMN organization_id SET NOT NULL,
    ALTER COLUMN project_id SET NOT NULL,
    ALTER COLUMN provider SET NOT NULL,
    ALTER COLUMN environment SET NOT NULL,
    DROP CONSTRAINT custody_wallets_single_owner,
    DROP COLUMN custody_config_id;

DROP TABLE custody_configs;

-- sdp:migration-compat: breaking
-- sdp:migration-locks: blocking
-- Every custody wallet carries its own organization, project, provider and
-- environment, so a Managed wallet no longer needs its custody config to say
-- whose it is.
--
-- 1. organization_id, project_id, provider and environment are added and filled
--    from the wallet's config (Managed) or Connection (BYOK, environment from
--    the Connection's project). They stay nullable here: the running image
--    does not write them yet, so a BEFORE INSERT trigger fills them the same
--    way for any row inserted without them. The migration that drops
--    custody_configs drops the trigger and sets them NOT NULL.
-- 2. Before the fill, Managed wallets under a config that is not active, and
--    every `local` Managed wallet, become inactive. `local` now signs only with
--    the deployment key, so a wallet holding a per-project key can no longer
--    sign.
-- 3. (project_id, organization_id) references projects (id, organization_id)
--    (unique index from 0195): a wallet's organization is its project's.
-- 4. (project_id, environment) references projects (id, environment) (0126),
--    and a Managed wallet's environment must be 'sandbox': the Sandbox-only
--    rule for Managed custody moves from the config to the wallet. ON UPDATE
--    RESTRICT keeps a project holding wallets from changing environment.
-- 5. A BYOK wallet's organization, project and provider must equal its
--    Connection's.
-- 6. One active Managed wallet per (project, provider, provider wallet id).
--
-- Every constraint passes a row whose new columns are NULL, so the running
-- image keeps working on this schema.
--
-- Both project foreign keys cascade on delete, as project -> config -> wallet
-- does today. The config foreign key stays until the config table is dropped.
--
-- Breaking: wallets under a non-active config and `local` wallets become
-- inactive. Blocking: custody_wallets and custody_connections hold a few rows
-- per project and carry no traffic yet, so the constraints are validated and
-- the indexes built inside the ACCESS EXCLUSIVE lock the backfill already
-- holds.

SET LOCAL lock_timeout = '5s';

LOCK TABLE projects, custody_configs, custody_connections, custody_wallets
    IN ACCESS EXCLUSIVE MODE;

ALTER TABLE custody_wallets
    ADD COLUMN organization_id TEXT,
    ADD COLUMN project_id TEXT,
    ADD COLUMN provider TEXT,
    ADD COLUMN environment TEXT;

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
 WHERE config.id = wallet.custody_config_id;

UPDATE custody_wallets wallet
   SET organization_id = connection.organization_id,
       project_id = connection.project_id,
       provider = connection.provider,
       environment = project.environment
  FROM custody_connections connection
  JOIN projects project ON project.id = connection.project_id
 WHERE connection.id = wallet.custody_connection_id;

CREATE FUNCTION sdp_custody_wallet_fill_scope() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.organization_id IS NOT NULL THEN
        RETURN NEW;
    END IF;

    IF NEW.custody_config_id IS NOT NULL THEN
        SELECT config.organization_id, config.project_id, config.provider, config.project_environment
          INTO NEW.organization_id, NEW.project_id, NEW.provider, NEW.environment
          FROM custody_configs config
         WHERE config.id = NEW.custody_config_id;
    ELSIF NEW.custody_connection_id IS NOT NULL THEN
        SELECT connection.organization_id, connection.project_id, connection.provider, project.environment
          INTO NEW.organization_id, NEW.project_id, NEW.provider, NEW.environment
          FROM custody_connections connection
          JOIN projects project ON project.id = connection.project_id
         WHERE connection.id = NEW.custody_connection_id;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER custody_wallets_fill_scope
    BEFORE INSERT ON custody_wallets
    FOR EACH ROW EXECUTE FUNCTION sdp_custody_wallet_fill_scope();

ALTER TABLE custody_connections
    ADD CONSTRAINT custody_connections_wallet_scope_key
        UNIQUE (id, organization_id, project_id, provider);

ALTER TABLE custody_wallets
    ADD CONSTRAINT custody_wallets_project_organization_fkey
        FOREIGN KEY (project_id, organization_id)
        REFERENCES projects (id, organization_id)
        ON DELETE CASCADE,
    ADD CONSTRAINT custody_wallets_project_environment_fkey
        FOREIGN KEY (project_id, environment)
        REFERENCES projects (id, environment)
        ON UPDATE RESTRICT
        ON DELETE CASCADE,
    ADD CONSTRAINT custody_wallets_managed_sandbox_check
        CHECK (custody_connection_id IS NOT NULL OR environment = 'sandbox'),
    ADD CONSTRAINT custody_wallets_connection_scope_fkey
        FOREIGN KEY (custody_connection_id, organization_id, project_id, provider)
        REFERENCES custody_connections (id, organization_id, project_id, provider)
        ON DELETE RESTRICT;

CREATE UNIQUE INDEX custody_wallets_managed_active_wallet_key
    ON custody_wallets (project_id, provider, wallet_id)
    WHERE custody_connection_id IS NULL AND status = 'active';

CREATE INDEX custody_wallets_scope_idx
    ON custody_wallets (organization_id, project_id, provider);

-- A deleted organization's legacy custody configs are archived with their
-- ciphertext erased (DeletedOrganizationSecretsStore). Only an archived config
-- may hold none. The previous image reads a config only for requests a deleted
-- organization can no longer make. IF EXISTS: the custody-config train may
-- drop the table first.
ALTER TABLE IF EXISTS custody_configs
    ALTER COLUMN config_encrypted DROP NOT NULL,
    ADD CONSTRAINT custody_configs_erased_only_archived_check
        CHECK (config_encrypted IS NOT NULL OR status = 'archived') NOT VALID;

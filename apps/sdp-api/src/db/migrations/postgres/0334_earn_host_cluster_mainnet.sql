-- sdp:migration-compat: breaking
-- sdp:migration-locks: blocking
-- Rename the stored Solana cluster id mainnet-beta to mainnet in Earn (Solana
-- no longer calls it mainnet-beta).
--
-- The previous image reads either id and compares host_cluster through a
-- normalizing expression (stored-cluster.ts), but still writes mainnet-beta.
-- The trigger rewrites those writes to mainnet, so the tightened CHECKs hold
-- while it drains and no row goes back to the old id. A later migration drops
-- the trigger once no image writes mainnet-beta.
--
-- Blocking locks are harmless here: the three tables hold one row per
-- catalogued strategy, a few hundred at most, and the CHECKs are added
-- NOT VALID and validated in a later migration.

CREATE OR REPLACE FUNCTION earn_host_cluster_mainnet() RETURNS trigger AS $$
BEGIN
  IF NEW.host_cluster = 'mainnet-beta' THEN
    NEW.host_cluster := 'mainnet';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER earn_strategies_host_cluster_mainnet
BEFORE INSERT OR UPDATE ON earn_strategies
FOR EACH ROW EXECUTE FUNCTION earn_host_cluster_mainnet();

CREATE TRIGGER earn_vault_compositions_host_cluster_mainnet
BEFORE INSERT OR UPDATE ON earn_vault_compositions
FOR EACH ROW EXECUTE FUNCTION earn_host_cluster_mainnet();

CREATE TRIGGER earn_strategy_title_overrides_host_cluster_mainnet
BEFORE INSERT OR UPDATE ON earn_strategy_title_overrides
FOR EACH ROW EXECUTE FUNCTION earn_host_cluster_mainnet();

ALTER TABLE earn_vault_compositions
  DROP CONSTRAINT IF EXISTS earn_vault_compositions_host_cluster_check;
ALTER TABLE earn_strategy_title_overrides
  DROP CONSTRAINT IF EXISTS earn_strategy_title_overrides_host_cluster_check;

UPDATE earn_strategies SET host_cluster = 'mainnet' WHERE host_cluster = 'mainnet-beta';
UPDATE earn_vault_compositions SET host_cluster = 'mainnet' WHERE host_cluster = 'mainnet-beta';
UPDATE earn_strategy_title_overrides SET host_cluster = 'mainnet' WHERE host_cluster = 'mainnet-beta';

ALTER TABLE earn_vault_compositions
  ADD CONSTRAINT earn_vault_compositions_host_cluster_check
  CHECK (host_cluster IN ('devnet', 'mainnet')) NOT VALID;
ALTER TABLE earn_strategy_title_overrides
  ADD CONSTRAINT earn_strategy_title_overrides_host_cluster_check
  CHECK (host_cluster IN ('devnet', 'mainnet')) NOT VALID;

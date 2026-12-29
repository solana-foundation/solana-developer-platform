-- Validate the host_cluster CHECKs 0334 added NOT VALID. 0334 rewrote every
-- mainnet-beta row in the same transaction that added them, and its trigger
-- rewrites any later mainnet-beta write, so the scan finds nothing to refuse.
ALTER TABLE earn_vault_compositions VALIDATE CONSTRAINT earn_vault_compositions_host_cluster_check;
ALTER TABLE earn_strategy_title_overrides
  VALIDATE CONSTRAINT earn_strategy_title_overrides_host_cluster_check;

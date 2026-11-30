-- Public provider market data, shared across project environments. No tenant data.
-- Additive: previous revisions neither read nor write this cache.
CREATE TABLE earn_vault_compositions (
  provider TEXT NOT NULL,
  provider_reference TEXT NOT NULL,
  host_cluster TEXT NOT NULL CHECK (host_cluster IN ('devnet', 'mainnet-beta')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  snapshot JSONB,
  last_attempt_slot BIGINT NOT NULL,
  PRIMARY KEY (provider, provider_reference, host_cluster)
);

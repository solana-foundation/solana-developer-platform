-- Public display metadata shared across projects and environments; no tenant data.
-- Additive: previous revisions continue using provider-supplied catalogue names.
CREATE TABLE earn_strategy_title_overrides (
  provider TEXT NOT NULL,
  provider_reference TEXT NOT NULL,
  host_cluster TEXT NOT NULL CHECK (host_cluster IN ('devnet', 'mainnet-beta')),
  title TEXT NOT NULL CHECK (length(btrim(title)) > 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  PRIMARY KEY (provider, provider_reference, host_cluster)
);

-- Page headings and matching Vault IDs checked on kamino.com on 2026-12-09.
-- These are fixed display titles, never a source of curator or risk claims.
-- No website polling or automatic title updates. Unmapped vaults retain their
-- provider-supplied names, including devnet vaults without a published page.
INSERT INTO earn_strategy_title_overrides (provider, provider_reference, host_cluster, title)
VALUES
  -- https://kamino.com/earn/lend/steakhouse-usdg-high-yield/vault-overview
  ('kamino', 'BoZDRc1RDY9FzUZZ19WT4GbtTnnbXQ8AGSU5ByEw3ut5', 'mainnet-beta', 'Steakhouse USDG High Yield'),
  -- https://kamino.com/earn/lend/steakhouse-usdc/vault-overview
  ('kamino', 'HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E', 'mainnet-beta', 'Steakhouse USDC'),
  -- https://kamino.com/earn/lend/steakhouse-usdc-high-yield/vault-overview
  ('kamino', 'BEEfo7xwgK2ZP13Pxo7qqTPzAteKJmXjVWtMWcXSvbn2', 'mainnet-beta', 'Steakhouse USDC High Yield'),
  -- https://kamino.com/earn/lend/B5pjfZAiKjyUEuqB2694NHrsjcaM67uuJaWqjzTVtzR6
  ('kamino', 'B5pjfZAiKjyUEuqB2694NHrsjcaM67uuJaWqjzTVtzR6', 'mainnet-beta', 'Kamino Institutional Commodity Yield'),
  -- https://kamino.com/earn/lend/rockawayx-rwa-usdc/vault-overview
  ('kamino', 'DWSXb18xZApz29vnQpgR2m6MynCT7PznaXt7Ut7M7KaP', 'mainnet-beta', 'RockawayX RWA USDC'),
  -- https://kamino.com/earn/lend/sentora-pyusd/vault-overview
  ('kamino', 'A2wsxhA7pF4B2UKVfXocb6TAAP9ipfPJam6oMKgDE5BK', 'mainnet-beta', 'Sentora PYUSD');

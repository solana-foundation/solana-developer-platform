-- A Managed custody wallet no longer needs a custody config: a wallet is Managed
-- exactly when it has no Connection, and it carries its own scope (0251).
-- custody_wallets_exactly_one_owner (0046) required one of config or Connection;
-- it becomes "never both" until the config column is dropped.

SET LOCAL lock_timeout = '5s';

LOCK TABLE custody_wallets IN ACCESS EXCLUSIVE MODE;

ALTER TABLE custody_wallets
    DROP CONSTRAINT custody_wallets_exactly_one_owner,
    ADD CONSTRAINT custody_wallets_single_owner
        CHECK (custody_config_id IS NULL OR custody_connection_id IS NULL);

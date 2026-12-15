-- Existing owners (including inserts from the previous revision) need one
-- inventory before they can go idle. New writers know which versions they own.
-- Exact cleanup can also finish on a rejected installation with no retention
-- deadline. The first inventory imports legacy destruction confirmations per
-- container, avoiding a table-wide update under the ALTER lock. Their exact
-- completion times are unknown, so the timestamp stays null for those rows.
ALTER TABLE provider_credentials
    ADD COLUMN secret_initial_cleanup TEXT NOT NULL DEFAULT 'inventory',
    ADD CONSTRAINT provider_credentials_initial_cleanup_check
      CHECK (secret_initial_cleanup IN ('inventory', 'fireblocks_key', 'none')) NOT VALID,
    ADD COLUMN secret_cleanup_status TEXT NOT NULL DEFAULT 'unconfirmed',
    ADD CONSTRAINT provider_credentials_cleanup_status_check
      CHECK (secret_cleanup_status IN ('unconfirmed', 'completed')) NOT VALID,
    ADD COLUMN secret_cleanup_completed_at TIMESTAMPTZ;

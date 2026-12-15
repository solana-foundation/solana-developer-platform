-- Existing owners (including inserts from the previous revision) need one
-- inventory before they can go idle. New writers know which versions they own.
-- Exact cleanup can also finish on a rejected installation with no retention
-- deadline. Record completion independently of rollback and legacy observations.
ALTER TABLE provider_credentials
    ADD COLUMN secret_initial_cleanup TEXT DEFAULT 'inventory',
    ADD CONSTRAINT provider_credentials_initial_cleanup_check
      CHECK (secret_initial_cleanup IN ('inventory', 'fireblocks_key')) NOT VALID,
    ADD COLUMN secret_cleanup_completed_at TIMESTAMPTZ;

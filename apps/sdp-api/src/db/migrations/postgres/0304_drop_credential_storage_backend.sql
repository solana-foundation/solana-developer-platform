-- sdp:migration-compat: breaking
-- The validated checks from 0303 also cover writes between migrations.
-- DROP COLUMN removes the old location and backend checks with their columns.
ALTER TABLE provider_credentials
    DROP COLUMN storage_backend,
    DROP COLUMN encrypted_secret_payload;

ALTER TABLE provider_credentials
    RENAME CONSTRAINT provider_credentials_secret_reference_check
    TO provider_credentials_secret_location_check;

ALTER TABLE secret_retirements DROP COLUMN storage_backend;

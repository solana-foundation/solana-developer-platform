-- Provider credentials and secret retirements are held in Secret Manager, so
-- new rows record it without the API naming it.

SET LOCAL lock_timeout = '5s';

ALTER TABLE provider_credentials ALTER COLUMN storage_backend SET DEFAULT 'gcp_secret_manager';

ALTER TABLE secret_retirements ALTER COLUMN storage_backend SET DEFAULT 'gcp_secret_manager';

-- New API keys record created_at as ISO 8601 UTC, the format the API serves.

SET LOCAL lock_timeout = '5s';

ALTER TABLE api_keys ALTER COLUMN created_at SET DEFAULT sdp_iso_now();

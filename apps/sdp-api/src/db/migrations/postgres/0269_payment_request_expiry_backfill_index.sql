-- sdp:migration-mode: non-transactional
-- Keep completed rows out of batch selection across runs, including retries.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payment_requests_expiry_backfill_pending
  ON payment_requests (id)
  WHERE expires_at IS NOT NULL AND expires_at_ts IS NULL;

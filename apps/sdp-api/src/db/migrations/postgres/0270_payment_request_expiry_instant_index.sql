-- sdp:migration-mode: non-transactional
-- Keep typed expiry range scans bounded in both reconciliation lanes.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payment_requests_status_expiry_instant
  ON payment_requests (status, expires_at_ts)
  WHERE expires_at_ts IS NOT NULL AND status IN ('awaiting_payment', 'expired');

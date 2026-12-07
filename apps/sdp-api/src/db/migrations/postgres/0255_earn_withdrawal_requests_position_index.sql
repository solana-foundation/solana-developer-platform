-- sdp:migration-mode: non-transactional
-- Earnings read a position's queued requests by position (aggregatePositionLedgers),
-- as does the empty-holding close-out probe.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_earn_vault_withdrawal_requests_position
  ON earn_vault_withdrawal_requests (position_id);

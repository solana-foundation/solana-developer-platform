-- sdp:migration-mode: non-transactional
CREATE INDEX CONCURRENTLY IF NOT EXISTS operations_earn_owner_withdrawal_wait
  ON operations (environment, owner_scan_waiting_since)
  WHERE status = 'prepared' AND owner_scan_waiting_since IS NOT NULL;

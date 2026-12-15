-- sdp:migration-mode: non-transactional
CREATE INDEX CONCURRENTLY IF NOT EXISTS operations_wallet_scan_due
    ON operations (environment, wallet_scan_due_at, id)
    WHERE status = 'prepared' AND wallet_scan_due_at IS NOT NULL;

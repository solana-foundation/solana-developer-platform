-- sdp:migration-mode: non-transactional
CREATE INDEX CONCURRENTLY IF NOT EXISTS operations_earn_deposit_scan_due
  ON operations (environment,
    (COALESCE(deposit_scan_at, sdp_try_parse_timestamp(created_at))), id)
  WHERE kind = 'earn.deposit' AND status = 'prepared'
    AND deposit_scan_status <> 'completed'
    AND next_action ->> 'type' = 'sign_transaction';

-- sdp:migration-mode: non-transactional
CREATE INDEX CONCURRENTLY IF NOT EXISTS operations_earn_owner_scan_due
  ON operations (environment,
    (COALESCE(owner_scan_at, sdp_try_parse_timestamp(created_at))), id)
  WHERE (kind = 'earn.deposit' OR (kind = 'earn.withdraw' AND terms ->> 'selectedOptionId' = 'direct'))
    AND status = 'prepared'
    AND owner_scan_status <> 'completed' AND owner_scan_status <> 'held'
    AND next_action ->> 'type' = 'sign_transaction';

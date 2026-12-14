-- sdp:migration-mode: non-transactional
-- The inbox claims one event at a time. Index its exact UTC order so each
-- replay avoids sorting the pending queue.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ramp_webhook_events_pending_instant
  ON ramp_webhook_events ((sdp_try_parse_timestamp(created_at)), id)
  WHERE status = 'pending';

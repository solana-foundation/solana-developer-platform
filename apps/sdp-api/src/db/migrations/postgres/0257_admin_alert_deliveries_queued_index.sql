-- sdp:migration-mode: non-transactional
-- The delivery worker claims `queued` deliveries (0256) beside `pending` ones, oldest first, like
-- `admin_alert_deliveries_pending`. Built CONCURRENTLY because the table is live.
CREATE INDEX CONCURRENTLY IF NOT EXISTS admin_alert_deliveries_queued
    ON admin_alert_deliveries (created_at)
    WHERE status = 'queued';

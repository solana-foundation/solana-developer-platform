-- sdp:migration-mode: non-transactional
-- One live collection attempt per subscription period, now with `sent` (PRO-2493): a direct
-- collection whose transfer was saved and broadcast holds its period as `processing` did. It
-- replaces 0016's idx_payment_subscription_attempts_active_due, which leaves `sent` out; nothing
-- writes `sent` before this index exists, so it holds the same rows. The old index is dropped in
-- a later migration once no image relies on it. The table is live, so the build is CONCURRENTLY.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_payment_subscription_attempts_live_due
  ON payment_subscription_collection_attempts (organization_id, project_id, subscription_id, due_at)
  WHERE status IN ('pending', 'processing', 'sent', 'confirmed');

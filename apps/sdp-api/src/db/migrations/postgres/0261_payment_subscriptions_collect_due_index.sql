-- sdp:migration-mode: non-transactional
-- The direct-subscription collector's due scan (PRO-2493). payment_subscriptions is live, so the
-- index is built CONCURRENTLY.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payment_subscriptions_active_due
  ON payment_subscriptions (next_collection_due_at, id) WHERE status = 'active';

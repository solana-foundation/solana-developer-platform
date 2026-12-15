-- sdp:migration-mode: non-transactional
-- A direct subscription's keyed collect (PRO-2493) answers every settled outcome under its
-- Idempotency-Key, failed and skipped included: a skipped period already moved the due time on,
-- so running the same key again could charge another period. One direct attempt per key, in any
-- status. Recurring payments keep 0135's index, which lets a failed attempt run again under its
-- key. payment_subscription_collection_attempts is live, so the index is built CONCURRENTLY.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS
  payment_subscription_collection_attempts_direct_idempotency_key_idx
  ON payment_subscription_collection_attempts (organization_id, project_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND (metadata ->> 'direct') = 'true';

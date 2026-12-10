-- sdp:migration-mode: non-transactional
-- One live collection attempt per Idempotency-Key, now with `sent` (PRO-2493), the statuses
-- COLLECTION_ATTEMPT_STATUSES_ANSWERING_IDEMPOTENCY_KEY lists. It replaces 0135's
-- payment_subscription_collection_attempts_idempotency_key_idx, which leaves `sent` out; nothing
-- writes `sent` before this index exists, so it holds the same rows. The old index is dropped in
-- a later migration once no image relies on it. The table is live, so the build is CONCURRENTLY.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS
  payment_subscription_collection_attempts_live_idempotency_key_idx
  ON payment_subscription_collection_attempts (organization_id, project_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND status IN ('pending', 'processing', 'sent', 'confirmed');

-- Direct subscriptions (PRO-2493): `collection_retry_at` is when the collection job tries a due
-- subscription again after a pass failed before recording any attempt, such as a plan whose mint
-- can no longer be read. The due scan skips the row until then, so rows that keep failing take
-- their turn instead of holding the front of every batch. A failed attempt keeps its own backoff
-- and pause. Nullable with no default, so the add rewrites nothing.
ALTER TABLE payment_subscriptions
    ADD COLUMN collection_retry_at TIMESTAMPTZ;

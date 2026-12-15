-- sdp:migration-mode: non-transactional
-- A plain signature index, so lookups by signature keep an index once the
-- unique constraint below is dropped (0303).
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payment_transfers_signature
    ON payment_transfers (signature)
    WHERE signature IS NOT NULL;

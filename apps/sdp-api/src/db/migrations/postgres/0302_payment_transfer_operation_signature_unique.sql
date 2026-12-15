-- sdp:migration-mode: non-transactional
-- A transaction is at most one SDP operation row. Recorded deposits are unique
-- by movement instead (0300): one transaction can carry several, and a deposit
-- can share its transaction with another organization send. This index takes
-- over from the global signature constraint, which 0303 drops.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_payment_transfers_operation_signature
    ON payment_transfers (signature)
    WHERE signature IS NOT NULL AND observed_at IS NULL;

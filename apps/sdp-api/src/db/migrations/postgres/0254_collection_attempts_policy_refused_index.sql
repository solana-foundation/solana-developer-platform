-- sdp:migration-mode: non-transactional
-- The custody policy admin alert reads, once a minute, the collection attempts a custody wallet's
-- own policy refused in the last window. Partial, so it holds only those rows. Built
-- CONCURRENTLY because payment_subscription_collection_attempts is live.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_collection_attempts_policy_refused
    ON payment_subscription_collection_attempts (updated_at)
    WHERE status = 'failed' AND error_code = 'CUSTODY_POLICY_REFUSED';

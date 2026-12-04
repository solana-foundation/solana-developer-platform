-- sdp:migration-mode: non-transactional
-- The custody policy admin alert reads, once a minute, the operations that failed in the last
-- window because a custody wallet's own policy refused to sign. Transfers and recurring payments
-- already have a (status, updated_at) index; operations has none. Partial, so it holds only those
-- rows. Built CONCURRENTLY because operations is live.
CREATE INDEX CONCURRENTLY IF NOT EXISTS operations_policy_refused
    ON operations (updated_at)
    WHERE status = 'failed' AND (error ->> 'code') = 'CUSTODY_POLICY_REFUSED';

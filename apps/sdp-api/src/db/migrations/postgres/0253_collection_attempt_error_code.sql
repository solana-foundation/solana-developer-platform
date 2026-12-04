-- The error code a failed collection attempt ended with, beside its message. The custody policy
-- admin alert reads `CUSTODY_POLICY_REFUSED` here rather than from the pause it caused, which a
-- resume clears. Nullable and read by nothing the previous image runs.
ALTER TABLE payment_subscription_collection_attempts ADD COLUMN IF NOT EXISTS error_code TEXT;

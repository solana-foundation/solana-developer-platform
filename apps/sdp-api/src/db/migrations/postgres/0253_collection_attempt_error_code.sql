-- What a failed collection attempt ended with, beside its message: the error code, and the custody
-- wallet that was asked to sign. The custody policy admin alert reads these rather than the pause
-- the refusal caused, which a resume clears, or the schedule's current wallet, which an edit can
-- change. Nullable and read by nothing the previous image runs.
ALTER TABLE payment_subscription_collection_attempts
    ADD COLUMN IF NOT EXISTS error_code TEXT,
    ADD COLUMN IF NOT EXISTS failed_custody_wallet_id TEXT;

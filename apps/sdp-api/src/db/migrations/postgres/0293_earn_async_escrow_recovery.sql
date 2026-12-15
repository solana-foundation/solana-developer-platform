-- Lock the specific expired escrow before requesting provider approval.
-- A definitive no-effect outcome releases the build, and a landed cancel
-- hands ownership to the withdrawal action in the same transaction.
ALTER TABLE earn_vault_withdrawal_requests ADD COLUMN async_cancel_build_id TEXT;

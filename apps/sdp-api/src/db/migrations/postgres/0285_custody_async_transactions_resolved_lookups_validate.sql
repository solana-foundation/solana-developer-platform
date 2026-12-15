-- sdp:migration-locks: blocking
-- Validate the object constraint separately after adding resolved_lookup_accounts.
--
-- Blocking: the constraint scan is one pass over a small table.

SET LOCAL lock_timeout = '5s';

ALTER TABLE custody_async_transactions
    VALIDATE CONSTRAINT custody_async_transactions_resolved_lookups_check;

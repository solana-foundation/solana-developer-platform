-- sdp:migration-locks: blocking
-- Validates the object check 0271 added NOT VALID: every row was written after
-- the column existed, so the scan reads only nulls and empty objects.
--
-- Blocking: the constraint scan is one pass over a small table.

SET LOCAL lock_timeout = '5s';

ALTER TABLE custody_async_transactions
    VALIDATE CONSTRAINT custody_async_transactions_resolved_lookups_check;

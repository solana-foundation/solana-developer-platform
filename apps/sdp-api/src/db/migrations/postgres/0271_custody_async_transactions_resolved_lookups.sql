-- sdp:migration-locks: blocking
-- A finalized v0 receipt becomes unverifiable once the lookup table it names
-- closes: recovery can no longer resolve the requested message's accounts. Each
-- execution therefore persists the lookup-table contents it was prepared with,
-- so its requested half verifies from the row and its executed half
-- reconstructs the provider's own loads from the receipt's `loadedAddresses`.
--
-- The column holds one JSON object keyed by lookup-table address, so its
-- contents are checked to be objects, not arrays or scalars.
--
-- Blocking: custody_async_transactions holds one row per accepted async
-- execution and the column is nullable, so the add takes only a brief lock.

SET LOCAL lock_timeout = '5s';

ALTER TABLE custody_async_transactions
    ADD COLUMN resolved_lookup_accounts JSONB;

ALTER TABLE custody_async_transactions
    ADD CONSTRAINT custody_async_transactions_resolved_lookups_check
        CHECK (resolved_lookup_accounts IS NULL OR jsonb_typeof(resolved_lookup_accounts) = 'object')
        NOT VALID;

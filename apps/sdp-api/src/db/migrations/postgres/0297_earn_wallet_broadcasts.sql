-- Owner wallets can send the exact preparation without returning its bytes.
-- History checks have their own schedule. They never wake execution on a
-- miss. Only a verified finalized receipt supplies a slot, and only the
-- matching observation-only attempt may consume it.
ALTER TABLE operations
    ADD COLUMN wallet_scan_due_at TIMESTAMPTZ,
    ADD COLUMN wallet_scan_before TEXT,
    ADD COLUMN wallet_receipt JSONB;

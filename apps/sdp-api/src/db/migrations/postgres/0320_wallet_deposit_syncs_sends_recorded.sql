-- When the deposit sync started recording sends from the address (ADR 0015).
-- The revision before it read past sends without recording them, so an address
-- it scanned has sends behind its scan position. Null until this revision first
-- claims the address: that claim restarts the scan, so the first read (the last
-- 24 hours, and at least the newest 200 transactions per address) records them.
-- The previous revision neither reads nor writes the column.
ALTER TABLE wallet_deposit_syncs
    ADD COLUMN IF NOT EXISTS sends_recorded_at TIMESTAMPTZ;

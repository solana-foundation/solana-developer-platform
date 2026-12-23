-- A wait starts when an earlier deposit first blocks a pinned withdrawal.
-- The scan lease moves on each retry and cannot measure elapsed time.
ALTER TABLE operations ADD COLUMN owner_scan_waiting_since timestamptz;

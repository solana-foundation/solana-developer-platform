-- Slots of the head and until signatures. A full pass has searched every
-- finalized owner signature through owner_scan_until_slot, so an observed
-- withdrawal from discovered shares can stop waiting for an earlier deposit
-- scan once that scan has passed its landing slot. NULL means unknown, as
-- after a pass the previous image finished: the withdrawal keeps waiting.
ALTER TABLE operations
  ADD COLUMN owner_scan_head_slot bigint,
  ADD COLUMN owner_scan_until_slot bigint;

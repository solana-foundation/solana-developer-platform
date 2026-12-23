-- An older worker can move either signature without writing its slot.
-- Save the source of each slot separately. Existing signatures cannot
-- prove which slot they belong to, so leave those pairs unknown.
ALTER TABLE operations
  ADD COLUMN owner_scan_head_slot_signature text,
  ADD COLUMN owner_scan_until_slot_signature text;

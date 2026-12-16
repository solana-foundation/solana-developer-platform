-- Independent of the execution queue. A scan can only observe an owner build.
-- NULL starts at preparation, including recent builds from the previous image.
ALTER TABLE operations
  ADD COLUMN deposit_scan_at timestamptz,
  ADD COLUMN deposit_scan_before_signature text,
  ADD COLUMN deposit_scan_until_signature text,
  ADD COLUMN deposit_scan_head_signature text;

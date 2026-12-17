-- Independent of the execution queue. A scan can only observe an owner build.
-- NULL starts at preparation, including recent builds from the previous image.
-- held keeps a finalized receipt that contradicts the prepared delivery pinned.
ALTER TABLE operations
  ADD COLUMN owner_scan_at timestamptz,
  ADD COLUMN owner_scan_before_signature text,
  ADD COLUMN owner_scan_until_signature text,
  ADD COLUMN owner_scan_head_signature text,
  ADD COLUMN owner_scan_candidate_signature text,
  ADD COLUMN owner_scan_candidate_slot bigint,
  ADD COLUMN owner_scan_status text NOT NULL DEFAULT 'ready',
  ADD CONSTRAINT operations_owner_scan_status_check CHECK (
    owner_scan_status IN ('ready', 'paging', 'receipt', 'final_pass',
                            'final_receipt', 'awaiting_time', 'completed', 'held')
  ) NOT VALID;

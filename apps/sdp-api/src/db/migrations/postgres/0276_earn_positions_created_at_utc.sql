-- Position cursors use the indexed (created_at, id) order. Both serving
-- revisions use the sdp_iso_now() default, but 0064 and 0065 copied old
-- values verbatim. Check those before taking the ALTER lock. Even NOT VALID
-- would block unrelated updates to a position with a bad creation time.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM earn_positions
    WHERE created_at COLLATE "C" IS DISTINCT FROM
          sdp_format_timestamp(sdp_try_parse_timestamp(created_at))
  ) THEN
    RAISE EXCEPTION 'Reconcile noncanonical earn_positions.created_at values before retrying';
  END IF;
END;
$$;

ALTER TABLE earn_positions
  ADD CONSTRAINT earn_positions_created_at_utc CHECK (
    created_at COLLATE "C" = sdp_format_timestamp(sdp_parse_timestamp(created_at))
  ) NOT VALID;

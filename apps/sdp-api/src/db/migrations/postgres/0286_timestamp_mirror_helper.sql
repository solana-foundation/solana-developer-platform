-- Legacy text remains authoritative until each reader and writer cuts over.
-- OLD fields are null on insert. Reuse an existing mirror on ordinary updates
-- so hot tables only parse clocks that changed or still need a backfill.
-- A malformed value stays visible in the source and blocks the parity check.
CREATE FUNCTION sdp_mirror_timestamp(
  source_text TEXT, previous_text TEXT, previous_instant TIMESTAMPTZ
) RETURNS TIMESTAMPTZ
LANGUAGE sql IMMUTABLE
AS $$
  SELECT CASE
    WHEN source_text IS NULL THEN NULL
    WHEN previous_instant IS NOT NULL AND source_text IS NOT DISTINCT FROM previous_text
      THEN previous_instant
    ELSE sdp_try_parse_timestamp(source_text)
  END;
$$;

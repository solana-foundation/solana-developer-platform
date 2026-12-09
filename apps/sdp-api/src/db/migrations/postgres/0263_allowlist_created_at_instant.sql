-- Expand without rewriting rows while the previous revision serves. Existing
-- rows are read through the UTC parser until the native column is backfilled.
ALTER TABLE allowlist ADD COLUMN created_at_instant TIMESTAMPTZ;

CREATE FUNCTION sdp_sync_allowlist_created_at_instant()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_instant := sdp_parse_timestamp(NEW.created_at);
  RETURN NEW;
END;
$$;

CREATE TRIGGER allowlist_sync_created_at_instant
BEFORE INSERT OR UPDATE OF created_at ON allowlist
FOR EACH ROW EXECUTE FUNCTION sdp_sync_allowlist_created_at_instant();

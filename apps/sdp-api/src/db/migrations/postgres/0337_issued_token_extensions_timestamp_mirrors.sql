-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE issued_token_extensions
  ADD COLUMN created_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_issued_token_extensions()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts
ON issued_token_extensions
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_issued_token_extensions();

-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE token_allowlists
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN revoked_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_token_allowlists()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.revoked_at_ts := sdp_mirror_timestamp(
    NEW.revoked_at, OLD.revoked_at, OLD.revoked_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  revoked_at, revoked_at_ts
ON token_allowlists
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_token_allowlists();

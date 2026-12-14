-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE dvp_leg_transfers
  ADD COLUMN created_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_dvp_leg_transfers()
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
ON dvp_leg_transfers
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_dvp_leg_transfers();

-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE dvp_leg_transfer_scans
  ADD COLUMN scanned_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_dvp_leg_transfer_scans()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.scanned_at_ts := sdp_mirror_timestamp(
    NEW.scanned_at, OLD.scanned_at, OLD.scanned_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  scanned_at, scanned_at_ts
ON dvp_leg_transfer_scans
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_dvp_leg_transfer_scans();

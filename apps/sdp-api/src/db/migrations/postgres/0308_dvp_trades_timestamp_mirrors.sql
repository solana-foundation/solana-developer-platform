-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE dvp_trades
  ADD COLUMN close_resolution_after_ts TIMESTAMPTZ,
  ADD COLUMN closed_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN observed_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_dvp_trades()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.close_resolution_after_ts := sdp_mirror_timestamp(
    NEW.close_resolution_after, OLD.close_resolution_after, OLD.close_resolution_after_ts);
  NEW.closed_at_ts := sdp_mirror_timestamp(
    NEW.closed_at, OLD.closed_at, OLD.closed_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.observed_at_ts := sdp_mirror_timestamp(
    NEW.observed_at, OLD.observed_at, OLD.observed_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  close_resolution_after, close_resolution_after_ts,
  closed_at, closed_at_ts,
  created_at, created_at_ts,
  observed_at, observed_at_ts,
  updated_at, updated_at_ts
ON dvp_trades
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_dvp_trades();

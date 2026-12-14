-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE earn_positions
  ADD COLUMN activated_at_ts TIMESTAMPTZ,
  ADD COLUMN closed_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_earn_positions()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.activated_at_ts := sdp_mirror_timestamp(
    NEW.activated_at, OLD.activated_at, OLD.activated_at_ts);
  NEW.closed_at_ts := sdp_mirror_timestamp(
    NEW.closed_at, OLD.closed_at, OLD.closed_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  activated_at, activated_at_ts,
  closed_at, closed_at_ts,
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON earn_positions
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_earn_positions();

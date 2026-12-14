-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE helius_rings_connections
  ADD COLUMN activated_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN deactivated_at_ts TIMESTAMPTZ,
  ADD COLUMN last_check_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_helius_rings_connections()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.activated_at_ts := sdp_mirror_timestamp(
    NEW.activated_at, OLD.activated_at, OLD.activated_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.deactivated_at_ts := sdp_mirror_timestamp(
    NEW.deactivated_at, OLD.deactivated_at, OLD.deactivated_at_ts);
  NEW.last_check_at_ts := sdp_mirror_timestamp(
    NEW.last_check_at, OLD.last_check_at, OLD.last_check_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  activated_at, activated_at_ts,
  created_at, created_at_ts,
  deactivated_at, deactivated_at_ts,
  last_check_at, last_check_at_ts,
  updated_at, updated_at_ts
ON helius_rings_connections
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_helius_rings_connections();

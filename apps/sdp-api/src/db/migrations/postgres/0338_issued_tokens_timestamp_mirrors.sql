-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE issued_tokens
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN deployed_at_ts TIMESTAMPTZ,
  ADD COLUMN total_supply_updated_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_issued_tokens()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.deployed_at_ts := sdp_mirror_timestamp(
    NEW.deployed_at, OLD.deployed_at, OLD.deployed_at_ts);
  NEW.total_supply_updated_at_ts := sdp_mirror_timestamp(
    NEW.total_supply_updated_at, OLD.total_supply_updated_at, OLD.total_supply_updated_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  deployed_at, deployed_at_ts,
  total_supply_updated_at, total_supply_updated_at_ts,
  updated_at, updated_at_ts
ON issued_tokens
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_issued_tokens();

-- Deploy the explicit projections first. See ADR 0014 for the backfill.
-- Earlier triggers can change clocks even on non-timestamp updates.
ALTER TABLE earn_strategies
  ADD COLUMN catalogue_delisted_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN rate_observed_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_earn_strategies()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.catalogue_delisted_at_ts := sdp_mirror_timestamp(
    NEW.catalogue_delisted_at, OLD.catalogue_delisted_at, OLD.catalogue_delisted_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.rate_observed_at_ts := sdp_mirror_timestamp(
    NEW.rate_observed_at, OLD.rate_observed_at, OLD.rate_observed_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE
ON earn_strategies
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_earn_strategies();

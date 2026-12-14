-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE helius_rings_runtime_health
  ADD COLUMN observed_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_helius_rings_runtime_health()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.observed_at_ts := sdp_mirror_timestamp(
    NEW.observed_at, OLD.observed_at, OLD.observed_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  observed_at, observed_at_ts
ON helius_rings_runtime_health
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_helius_rings_runtime_health();

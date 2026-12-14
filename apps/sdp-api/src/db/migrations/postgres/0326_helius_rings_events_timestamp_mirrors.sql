-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE helius_rings_events
  ADD COLUMN created_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_helius_rings_events()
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
ON helius_rings_events
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_helius_rings_events();

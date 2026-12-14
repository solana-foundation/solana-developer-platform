-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE helius_rings_timelocks
  ADD COLUMN released_at_ts TIMESTAMPTZ,
  ADD COLUMN unlock_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_helius_rings_timelocks()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.released_at_ts := sdp_mirror_timestamp(
    NEW.released_at, OLD.released_at, OLD.released_at_ts);
  NEW.unlock_at_ts := sdp_mirror_timestamp(
    NEW.unlock_at, OLD.unlock_at, OLD.unlock_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  released_at, released_at_ts,
  unlock_at, unlock_at_ts
ON helius_rings_timelocks
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_helius_rings_timelocks();

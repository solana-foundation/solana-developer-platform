-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE helius_rings_operations
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN photon_indexed_at_ts TIMESTAMPTZ,
  ADD COLUMN submission_started_at_ts TIMESTAMPTZ,
  ADD COLUMN timelock_unlock_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_helius_rings_operations()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.photon_indexed_at_ts := sdp_mirror_timestamp(
    NEW.photon_indexed_at, OLD.photon_indexed_at, OLD.photon_indexed_at_ts);
  NEW.submission_started_at_ts := sdp_mirror_timestamp(
    NEW.submission_started_at, OLD.submission_started_at, OLD.submission_started_at_ts);
  NEW.timelock_unlock_at_ts := sdp_mirror_timestamp(
    NEW.timelock_unlock_at, OLD.timelock_unlock_at, OLD.timelock_unlock_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  photon_indexed_at, photon_indexed_at_ts,
  submission_started_at, submission_started_at_ts,
  timelock_unlock_at, timelock_unlock_at_ts,
  updated_at, updated_at_ts
ON helius_rings_operations
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_helius_rings_operations();

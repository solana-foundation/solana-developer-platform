-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE fireblocks_signing_proposals
  ADD COLUMN cancel_requested_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN finished_at_ts TIMESTAMPTZ,
  ADD COLUMN last_polled_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_fireblocks_signing_proposals()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.cancel_requested_at_ts := sdp_mirror_timestamp(
    NEW.cancel_requested_at, OLD.cancel_requested_at, OLD.cancel_requested_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.finished_at_ts := sdp_mirror_timestamp(
    NEW.finished_at, OLD.finished_at, OLD.finished_at_ts);
  NEW.last_polled_at_ts := sdp_mirror_timestamp(
    NEW.last_polled_at, OLD.last_polled_at, OLD.last_polled_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  cancel_requested_at, cancel_requested_at_ts,
  created_at, created_at_ts,
  finished_at, finished_at_ts,
  last_polled_at, last_polled_at_ts,
  updated_at, updated_at_ts
ON fireblocks_signing_proposals
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_fireblocks_signing_proposals();

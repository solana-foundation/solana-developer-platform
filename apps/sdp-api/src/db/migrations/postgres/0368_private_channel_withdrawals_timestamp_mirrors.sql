-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE private_channel_withdrawals
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION sdp_mirror_private_channel_withdrawals()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON private_channel_withdrawals
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_private_channel_withdrawals();

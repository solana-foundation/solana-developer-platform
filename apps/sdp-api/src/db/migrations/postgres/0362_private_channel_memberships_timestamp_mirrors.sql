-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE private_channel_memberships
  ADD COLUMN added_at_ts TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION sdp_mirror_private_channel_memberships()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.added_at_ts := sdp_mirror_timestamp(
    NEW.added_at, OLD.added_at, OLD.added_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  added_at, added_at_ts
ON private_channel_memberships
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_private_channel_memberships();

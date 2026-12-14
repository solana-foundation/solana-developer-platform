-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE private_channel_users
  ADD COLUMN accepted_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN disabled_at_ts TIMESTAMPTZ,
  ADD COLUMN invited_at_ts TIMESTAMPTZ,
  ADD COLUMN provisioned_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION sdp_mirror_private_channel_users()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.accepted_at_ts := sdp_mirror_timestamp(
    NEW.accepted_at, OLD.accepted_at, OLD.accepted_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.disabled_at_ts := sdp_mirror_timestamp(
    NEW.disabled_at, OLD.disabled_at, OLD.disabled_at_ts);
  NEW.invited_at_ts := sdp_mirror_timestamp(
    NEW.invited_at, OLD.invited_at, OLD.invited_at_ts);
  NEW.provisioned_at_ts := sdp_mirror_timestamp(
    NEW.provisioned_at, OLD.provisioned_at, OLD.provisioned_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  accepted_at, accepted_at_ts,
  created_at, created_at_ts,
  disabled_at, disabled_at_ts,
  invited_at, invited_at_ts,
  provisioned_at, provisioned_at_ts,
  updated_at, updated_at_ts
ON private_channel_users
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_private_channel_users();

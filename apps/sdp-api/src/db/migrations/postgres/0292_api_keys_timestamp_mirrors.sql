-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE api_keys
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN expires_at_ts TIMESTAMPTZ,
  ADD COLUMN last_used_at_ts TIMESTAMPTZ,
  ADD COLUMN revoked_at_ts TIMESTAMPTZ,
  ADD COLUMN rotation_deadline_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_api_keys()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.expires_at_ts := sdp_mirror_timestamp(
    NEW.expires_at, OLD.expires_at, OLD.expires_at_ts);
  NEW.last_used_at_ts := sdp_mirror_timestamp(
    NEW.last_used_at, OLD.last_used_at, OLD.last_used_at_ts);
  NEW.revoked_at_ts := sdp_mirror_timestamp(
    NEW.revoked_at, OLD.revoked_at, OLD.revoked_at_ts);
  NEW.rotation_deadline_ts := sdp_mirror_timestamp(
    NEW.rotation_deadline, OLD.rotation_deadline, OLD.rotation_deadline_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  expires_at, expires_at_ts,
  last_used_at, last_used_at_ts,
  revoked_at, revoked_at_ts,
  rotation_deadline, rotation_deadline_ts
ON api_keys
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_api_keys();

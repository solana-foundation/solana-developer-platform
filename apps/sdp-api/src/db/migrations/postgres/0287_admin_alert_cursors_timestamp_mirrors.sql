-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE admin_alert_cursors
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_admin_alert_cursors()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  updated_at, updated_at_ts
ON admin_alert_cursors
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_admin_alert_cursors();

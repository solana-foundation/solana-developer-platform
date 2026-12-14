-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE admin_alerts
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN occurred_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_admin_alerts()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.occurred_at_ts := sdp_mirror_timestamp(
    NEW.occurred_at, OLD.occurred_at, OLD.occurred_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  occurred_at, occurred_at_ts
ON admin_alerts
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_admin_alerts();

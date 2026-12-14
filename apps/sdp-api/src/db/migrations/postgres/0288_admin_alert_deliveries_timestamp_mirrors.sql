-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE admin_alert_deliveries
  ADD COLUMN claimed_until_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN sent_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_admin_alert_deliveries()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.claimed_until_ts := sdp_mirror_timestamp(
    NEW.claimed_until, OLD.claimed_until, OLD.claimed_until_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.sent_at_ts := sdp_mirror_timestamp(
    NEW.sent_at, OLD.sent_at, OLD.sent_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  claimed_until, claimed_until_ts,
  created_at, created_at_ts,
  sent_at, sent_at_ts,
  updated_at, updated_at_ts
ON admin_alert_deliveries
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_admin_alert_deliveries();

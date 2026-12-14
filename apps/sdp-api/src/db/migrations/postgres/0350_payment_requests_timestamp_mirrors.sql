-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE payment_requests
  ADD COLUMN canceled_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN last_checked_at_ts TIMESTAMPTZ,
  ADD COLUMN last_verified_at_ts TIMESTAMPTZ,
  ADD COLUMN signature_scan_stuck_since_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_payment_requests()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.canceled_at_ts := sdp_mirror_timestamp(
    NEW.canceled_at, OLD.canceled_at, OLD.canceled_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.last_checked_at_ts := sdp_mirror_timestamp(
    NEW.last_checked_at, OLD.last_checked_at, OLD.last_checked_at_ts);
  NEW.last_verified_at_ts := sdp_mirror_timestamp(
    NEW.last_verified_at, OLD.last_verified_at, OLD.last_verified_at_ts);
  NEW.signature_scan_stuck_since_ts := sdp_mirror_timestamp(
    NEW.signature_scan_stuck_since, OLD.signature_scan_stuck_since, OLD.signature_scan_stuck_since_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  canceled_at, canceled_at_ts,
  created_at, created_at_ts,
  last_checked_at, last_checked_at_ts,
  last_verified_at, last_verified_at_ts,
  signature_scan_stuck_since, signature_scan_stuck_since_ts,
  updated_at, updated_at_ts
ON payment_requests
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_requests();

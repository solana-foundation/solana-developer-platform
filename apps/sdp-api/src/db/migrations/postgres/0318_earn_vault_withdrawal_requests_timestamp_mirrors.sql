-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE earn_vault_withdrawal_requests
  ADD COLUMN cancelled_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN fulfilled_at_ts TIMESTAMPTZ,
  ADD COLUMN last_checked_at_ts TIMESTAMPTZ,
  ADD COLUMN next_check_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_earn_vault_withdrawal_requests()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.cancelled_at_ts := sdp_mirror_timestamp(
    NEW.cancelled_at, OLD.cancelled_at, OLD.cancelled_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.fulfilled_at_ts := sdp_mirror_timestamp(
    NEW.fulfilled_at, OLD.fulfilled_at, OLD.fulfilled_at_ts);
  NEW.last_checked_at_ts := sdp_mirror_timestamp(
    NEW.last_checked_at, OLD.last_checked_at, OLD.last_checked_at_ts);
  NEW.next_check_at_ts := sdp_mirror_timestamp(
    NEW.next_check_at, OLD.next_check_at, OLD.next_check_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  cancelled_at, cancelled_at_ts,
  created_at, created_at_ts,
  fulfilled_at, fulfilled_at_ts,
  last_checked_at, last_checked_at_ts,
  next_check_at, next_check_at_ts,
  updated_at, updated_at_ts
ON earn_vault_withdrawal_requests
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_earn_vault_withdrawal_requests();

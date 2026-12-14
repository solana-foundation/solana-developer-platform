-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE earn_vault_withdrawal_request_reservations
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN expires_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_earn_vault_withdrawal_request_reservations()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.expires_at_ts := sdp_mirror_timestamp(
    NEW.expires_at, OLD.expires_at, OLD.expires_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  expires_at, expires_at_ts
ON earn_vault_withdrawal_request_reservations
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_earn_vault_withdrawal_request_reservations();

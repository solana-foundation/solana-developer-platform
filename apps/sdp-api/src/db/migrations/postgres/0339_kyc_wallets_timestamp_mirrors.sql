-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE kyc_wallets
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN status_changed_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ,
  ADD COLUMN verified_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_kyc_wallets()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.status_changed_at_ts := sdp_mirror_timestamp(
    NEW.status_changed_at, OLD.status_changed_at, OLD.status_changed_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  NEW.verified_at_ts := sdp_mirror_timestamp(
    NEW.verified_at, OLD.verified_at, OLD.verified_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  status_changed_at, status_changed_at_ts,
  updated_at, updated_at_ts,
  verified_at, verified_at_ts
ON kyc_wallets
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_kyc_wallets();

-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE moonpay_failed_transactions
  ADD COLUMN provider_observed_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_moonpay_failed_transactions()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.provider_observed_at_ts := sdp_mirror_timestamp(
    NEW.provider_observed_at, OLD.provider_observed_at, OLD.provider_observed_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  provider_observed_at, provider_observed_at_ts
ON moonpay_failed_transactions
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_moonpay_failed_transactions();

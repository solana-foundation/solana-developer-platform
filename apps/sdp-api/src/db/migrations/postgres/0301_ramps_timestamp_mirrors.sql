-- See ADR 0014. Define the functions before taking table locks. If a
-- table is busy, NOWAIT rolls this module back for the runner to retry.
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

CREATE FUNCTION sdp_mirror_ramp_webhook_events()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.discharged_at_ts := sdp_mirror_timestamp(
    NEW.discharged_at, OLD.discharged_at, OLD.discharged_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

LOCK TABLE
  moonpay_failed_transactions,
  ramp_webhook_events
IN ACCESS EXCLUSIVE MODE NOWAIT;

ALTER TABLE moonpay_failed_transactions
  ADD COLUMN provider_observed_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  provider_observed_at, provider_observed_at_ts
ON moonpay_failed_transactions
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_moonpay_failed_transactions();

ALTER TABLE ramp_webhook_events
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN discharged_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  discharged_at, discharged_at_ts,
  updated_at, updated_at_ts
ON ramp_webhook_events
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_ramp_webhook_events();

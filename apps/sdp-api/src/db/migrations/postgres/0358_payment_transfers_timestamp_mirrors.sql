-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE payment_transfers
  ADD COLUMN block_time_ts TIMESTAMPTZ,
  ADD COLUMN confirmed_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN finalization_last_polled_at_ts TIMESTAMPTZ,
  ADD COLUMN provider_observed_at_ts TIMESTAMPTZ,
  ADD COLUMN provider_status_last_polled_at_ts TIMESTAMPTZ,
  ADD COLUMN submission_started_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_payment_transfers()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.block_time_ts := sdp_mirror_timestamp(
    NEW.block_time, OLD.block_time, OLD.block_time_ts);
  NEW.confirmed_at_ts := sdp_mirror_timestamp(
    NEW.confirmed_at, OLD.confirmed_at, OLD.confirmed_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.finalization_last_polled_at_ts := sdp_mirror_timestamp(
    NEW.finalization_last_polled_at, OLD.finalization_last_polled_at, OLD.finalization_last_polled_at_ts);
  NEW.provider_observed_at_ts := sdp_mirror_timestamp(
    NEW.provider_observed_at, OLD.provider_observed_at, OLD.provider_observed_at_ts);
  NEW.provider_status_last_polled_at_ts := sdp_mirror_timestamp(
    NEW.provider_status_last_polled_at, OLD.provider_status_last_polled_at, OLD.provider_status_last_polled_at_ts);
  NEW.submission_started_at_ts := sdp_mirror_timestamp(
    NEW.submission_started_at, OLD.submission_started_at, OLD.submission_started_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  block_time, block_time_ts,
  confirmed_at, confirmed_at_ts,
  created_at, created_at_ts,
  finalization_last_polled_at, finalization_last_polled_at_ts,
  provider_observed_at, provider_observed_at_ts,
  provider_status_last_polled_at, provider_status_last_polled_at_ts,
  submission_started_at, submission_started_at_ts,
  updated_at, updated_at_ts
ON payment_transfers
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_transfers();

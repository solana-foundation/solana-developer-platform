-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE earn_wallet_withdrawal_request_transactions
  ADD COLUMN consumed_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN release_absence_observed_at_ts TIMESTAMPTZ,
  ADD COLUMN release_finalized_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_earn_wallet_withdrawal_request_transactions()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.consumed_at_ts := sdp_mirror_timestamp(
    NEW.consumed_at, OLD.consumed_at, OLD.consumed_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.release_absence_observed_at_ts := sdp_mirror_timestamp(
    NEW.release_absence_observed_at, OLD.release_absence_observed_at, OLD.release_absence_observed_at_ts);
  NEW.release_finalized_at_ts := sdp_mirror_timestamp(
    NEW.release_finalized_at, OLD.release_finalized_at, OLD.release_finalized_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  consumed_at, consumed_at_ts,
  created_at, created_at_ts,
  release_absence_observed_at, release_absence_observed_at_ts,
  release_finalized_at, release_finalized_at_ts,
  updated_at, updated_at_ts
ON earn_wallet_withdrawal_request_transactions
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_earn_wallet_withdrawal_request_transactions();

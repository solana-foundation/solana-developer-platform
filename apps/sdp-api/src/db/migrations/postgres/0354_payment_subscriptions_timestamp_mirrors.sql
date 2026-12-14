-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE payment_subscriptions
  ADD COLUMN cancel_at_ts TIMESTAMPTZ,
  ADD COLUMN canceled_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN current_period_start_at_ts TIMESTAMPTZ,
  ADD COLUMN next_collection_due_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_payment_subscriptions()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.cancel_at_ts := sdp_mirror_timestamp(
    NEW.cancel_at, OLD.cancel_at, OLD.cancel_at_ts);
  NEW.canceled_at_ts := sdp_mirror_timestamp(
    NEW.canceled_at, OLD.canceled_at, OLD.canceled_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.current_period_start_at_ts := sdp_mirror_timestamp(
    NEW.current_period_start_at, OLD.current_period_start_at, OLD.current_period_start_at_ts);
  NEW.next_collection_due_at_ts := sdp_mirror_timestamp(
    NEW.next_collection_due_at, OLD.next_collection_due_at, OLD.next_collection_due_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  cancel_at, cancel_at_ts,
  canceled_at, canceled_at_ts,
  created_at, created_at_ts,
  current_period_start_at, current_period_start_at_ts,
  next_collection_due_at, next_collection_due_at_ts,
  updated_at, updated_at_ts
ON payment_subscriptions
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_subscriptions();

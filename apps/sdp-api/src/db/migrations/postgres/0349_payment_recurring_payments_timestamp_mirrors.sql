-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE payment_recurring_payments
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN first_collection_at_ts TIMESTAMPTZ,
  ADD COLUMN next_collection_due_at_ts TIMESTAMPTZ,
  ADD COLUMN plan_created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_payment_recurring_payments()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.first_collection_at_ts := sdp_mirror_timestamp(
    NEW.first_collection_at, OLD.first_collection_at, OLD.first_collection_at_ts);
  NEW.next_collection_due_at_ts := sdp_mirror_timestamp(
    NEW.next_collection_due_at, OLD.next_collection_due_at, OLD.next_collection_due_at_ts);
  NEW.plan_created_at_ts := sdp_mirror_timestamp(
    NEW.plan_created_at, OLD.plan_created_at, OLD.plan_created_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  first_collection_at, first_collection_at_ts,
  next_collection_due_at, next_collection_due_at_ts,
  plan_created_at, plan_created_at_ts,
  updated_at, updated_at_ts
ON payment_recurring_payments
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_recurring_payments();

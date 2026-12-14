-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE payment_subscription_collection_attempts
  ADD COLUMN attempted_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN due_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_payment_subscription_collection_attempts()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.attempted_at_ts := sdp_mirror_timestamp(
    NEW.attempted_at, OLD.attempted_at, OLD.attempted_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.due_at_ts := sdp_mirror_timestamp(
    NEW.due_at, OLD.due_at, OLD.due_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  attempted_at, attempted_at_ts,
  created_at, created_at_ts,
  due_at, due_at_ts,
  updated_at, updated_at_ts
ON payment_subscription_collection_attempts
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_subscription_collection_attempts();

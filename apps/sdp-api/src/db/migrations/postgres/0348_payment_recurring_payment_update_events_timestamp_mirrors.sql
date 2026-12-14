-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE payment_recurring_payment_update_events
  ADD COLUMN created_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_payment_recurring_payment_update_events()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts
ON payment_recurring_payment_update_events
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_recurring_payment_update_events();

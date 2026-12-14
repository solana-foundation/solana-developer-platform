-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE operation_attempts
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN dispatch_started_at_ts TIMESTAMPTZ,
  ADD COLUMN execution_requested_at_ts TIMESTAMPTZ,
  ADD COLUMN first_execution_claimed_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_operation_attempts()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.dispatch_started_at_ts := sdp_mirror_timestamp(
    NEW.dispatch_started_at, OLD.dispatch_started_at, OLD.dispatch_started_at_ts);
  NEW.execution_requested_at_ts := sdp_mirror_timestamp(
    NEW.execution_requested_at, OLD.execution_requested_at, OLD.execution_requested_at_ts);
  NEW.first_execution_claimed_at_ts := sdp_mirror_timestamp(
    NEW.first_execution_claimed_at, OLD.first_execution_claimed_at, OLD.first_execution_claimed_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  dispatch_started_at, dispatch_started_at_ts,
  execution_requested_at, execution_requested_at_ts,
  first_execution_claimed_at, first_execution_claimed_at_ts
ON operation_attempts
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_operation_attempts();

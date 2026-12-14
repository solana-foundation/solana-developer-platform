-- See ADR 0014. Define the functions before taking table locks. If a
-- table is busy, NOWAIT rolls this module back for the runner to retry.
CREATE FUNCTION sdp_mirror_idempotency_keys()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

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

CREATE FUNCTION sdp_mirror_operations()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.cancel_requested_at_ts := sdp_mirror_timestamp(
    NEW.cancel_requested_at, OLD.cancel_requested_at, OLD.cancel_requested_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

LOCK TABLE
  idempotency_keys,
  operation_attempts,
  operations
IN ACCESS EXCLUSIVE MODE NOWAIT;

ALTER TABLE idempotency_keys
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON idempotency_keys
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_idempotency_keys();

ALTER TABLE operation_attempts
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN dispatch_started_at_ts TIMESTAMPTZ,
  ADD COLUMN execution_requested_at_ts TIMESTAMPTZ,
  ADD COLUMN first_execution_claimed_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  dispatch_started_at, dispatch_started_at_ts,
  execution_requested_at, execution_requested_at_ts,
  first_execution_claimed_at, first_execution_claimed_at_ts
ON operation_attempts
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_operation_attempts();

ALTER TABLE operations
  ADD COLUMN cancel_requested_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  cancel_requested_at, cancel_requested_at_ts,
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON operations
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_operations();

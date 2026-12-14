-- See ADR 0014. Define the functions before taking table locks. If a
-- table is busy, NOWAIT rolls this module back for the runner to retry.
CREATE FUNCTION sdp_mirror_provider_credentials()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.deactivated_at_ts := sdp_mirror_timestamp(
    NEW.deactivated_at, OLD.deactivated_at, OLD.deactivated_at_ts);
  NEW.last_failed_at_ts := sdp_mirror_timestamp(
    NEW.last_failed_at, OLD.last_failed_at, OLD.last_failed_at_ts);
  NEW.last_validated_at_ts := sdp_mirror_timestamp(
    NEW.last_validated_at, OLD.last_validated_at, OLD.last_validated_at_ts);
  NEW.secret_cleanup_absent_since_ts := sdp_mirror_timestamp(
    NEW.secret_cleanup_absent_since, OLD.secret_cleanup_absent_since, OLD.secret_cleanup_absent_since_ts);
  NEW.secret_cleanup_next_attempt_at_ts := sdp_mirror_timestamp(
    NEW.secret_cleanup_next_attempt_at, OLD.secret_cleanup_next_attempt_at, OLD.secret_cleanup_next_attempt_at_ts);
  NEW.secret_retention_expires_at_ts := sdp_mirror_timestamp(
    NEW.secret_retention_expires_at, OLD.secret_retention_expires_at, OLD.secret_retention_expires_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_secret_retirements()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.next_attempt_at_ts := sdp_mirror_timestamp(
    NEW.next_attempt_at, OLD.next_attempt_at, OLD.next_attempt_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

LOCK TABLE
  provider_credentials,
  secret_retirements
IN ACCESS EXCLUSIVE MODE NOWAIT;

ALTER TABLE provider_credentials
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN deactivated_at_ts TIMESTAMPTZ,
  ADD COLUMN last_failed_at_ts TIMESTAMPTZ,
  ADD COLUMN last_validated_at_ts TIMESTAMPTZ,
  ADD COLUMN secret_cleanup_absent_since_ts TIMESTAMPTZ,
  ADD COLUMN secret_cleanup_next_attempt_at_ts TIMESTAMPTZ,
  ADD COLUMN secret_retention_expires_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  deactivated_at, deactivated_at_ts,
  last_failed_at, last_failed_at_ts,
  last_validated_at, last_validated_at_ts,
  secret_cleanup_absent_since, secret_cleanup_absent_since_ts,
  secret_cleanup_next_attempt_at, secret_cleanup_next_attempt_at_ts,
  secret_retention_expires_at, secret_retention_expires_at_ts,
  updated_at, updated_at_ts
ON provider_credentials
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_provider_credentials();

ALTER TABLE secret_retirements
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN next_attempt_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  next_attempt_at, next_attempt_at_ts,
  updated_at, updated_at_ts
ON secret_retirements
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_secret_retirements();

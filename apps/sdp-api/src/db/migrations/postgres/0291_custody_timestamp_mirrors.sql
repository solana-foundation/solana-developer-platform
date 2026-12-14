-- See ADR 0014. Define the functions before taking table locks. If a
-- table is busy, NOWAIT rolls this module back for the runner to retry.
CREATE FUNCTION sdp_mirror_custody_connections()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.activated_at_ts := sdp_mirror_timestamp(
    NEW.activated_at, OLD.activated_at, OLD.activated_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.deactivated_at_ts := sdp_mirror_timestamp(
    NEW.deactivated_at, OLD.deactivated_at, OLD.deactivated_at_ts);
  NEW.last_check_at_ts := sdp_mirror_timestamp(
    NEW.last_check_at, OLD.last_check_at, OLD.last_check_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_custody_proposals()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.alerted_at_ts := sdp_mirror_timestamp(
    NEW.alerted_at, OLD.alerted_at, OLD.alerted_at_ts);
  NEW.cancel_acknowledged_at_ts := sdp_mirror_timestamp(
    NEW.cancel_acknowledged_at, OLD.cancel_acknowledged_at, OLD.cancel_acknowledged_at_ts);
  NEW.cancel_declined_at_ts := sdp_mirror_timestamp(
    NEW.cancel_declined_at, OLD.cancel_declined_at, OLD.cancel_declined_at_ts);
  NEW.cancel_requested_at_ts := sdp_mirror_timestamp(
    NEW.cancel_requested_at, OLD.cancel_requested_at, OLD.cancel_requested_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.first_missing_at_ts := sdp_mirror_timestamp(
    NEW.first_missing_at, OLD.first_missing_at, OLD.first_missing_at_ts);
  NEW.last_checked_at_ts := sdp_mirror_timestamp(
    NEW.last_checked_at, OLD.last_checked_at, OLD.last_checked_at_ts);
  NEW.last_polled_at_ts := sdp_mirror_timestamp(
    NEW.last_polled_at, OLD.last_polled_at, OLD.last_polled_at_ts);
  NEW.next_check_at_ts := sdp_mirror_timestamp(
    NEW.next_check_at, OLD.next_check_at, OLD.next_check_at_ts);
  NEW.recheck_requested_at_ts := sdp_mirror_timestamp(
    NEW.recheck_requested_at, OLD.recheck_requested_at, OLD.recheck_requested_at_ts);
  NEW.refused_at_ts := sdp_mirror_timestamp(
    NEW.refused_at, OLD.refused_at, OLD.refused_at_ts);
  NEW.signing_deadline_ts := sdp_mirror_timestamp(
    NEW.signing_deadline, OLD.signing_deadline, OLD.signing_deadline_ts);
  NEW.submission_started_at_ts := sdp_mirror_timestamp(
    NEW.submission_started_at, OLD.submission_started_at, OLD.submission_started_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_custody_wallets()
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

CREATE FUNCTION sdp_mirror_fireblocks_csr_requests()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.consumed_at_ts := sdp_mirror_timestamp(
    NEW.consumed_at, OLD.consumed_at, OLD.consumed_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.expires_at_ts := sdp_mirror_timestamp(
    NEW.expires_at, OLD.expires_at, OLD.expires_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_fireblocks_signing_proposals()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.cancel_requested_at_ts := sdp_mirror_timestamp(
    NEW.cancel_requested_at, OLD.cancel_requested_at, OLD.cancel_requested_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.finished_at_ts := sdp_mirror_timestamp(
    NEW.finished_at, OLD.finished_at, OLD.finished_at_ts);
  NEW.last_polled_at_ts := sdp_mirror_timestamp(
    NEW.last_polled_at, OLD.last_polled_at, OLD.last_polled_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

LOCK TABLE
  custody_connections,
  custody_proposals,
  custody_wallets,
  fireblocks_csr_requests,
  fireblocks_signing_proposals
IN ACCESS EXCLUSIVE MODE NOWAIT;

ALTER TABLE custody_connections
  ADD COLUMN activated_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN deactivated_at_ts TIMESTAMPTZ,
  ADD COLUMN last_check_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  activated_at, activated_at_ts,
  created_at, created_at_ts,
  deactivated_at, deactivated_at_ts,
  last_check_at, last_check_at_ts,
  updated_at, updated_at_ts
ON custody_connections
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_custody_connections();

ALTER TABLE custody_proposals
  ADD COLUMN alerted_at_ts TIMESTAMPTZ,
  ADD COLUMN cancel_acknowledged_at_ts TIMESTAMPTZ,
  ADD COLUMN cancel_declined_at_ts TIMESTAMPTZ,
  ADD COLUMN cancel_requested_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN first_missing_at_ts TIMESTAMPTZ,
  ADD COLUMN last_checked_at_ts TIMESTAMPTZ,
  ADD COLUMN last_polled_at_ts TIMESTAMPTZ,
  ADD COLUMN next_check_at_ts TIMESTAMPTZ,
  ADD COLUMN recheck_requested_at_ts TIMESTAMPTZ,
  ADD COLUMN refused_at_ts TIMESTAMPTZ,
  ADD COLUMN signing_deadline_ts TIMESTAMPTZ,
  ADD COLUMN submission_started_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  alerted_at, alerted_at_ts,
  cancel_acknowledged_at, cancel_acknowledged_at_ts,
  cancel_declined_at, cancel_declined_at_ts,
  cancel_requested_at, cancel_requested_at_ts,
  created_at, created_at_ts,
  first_missing_at, first_missing_at_ts,
  last_checked_at, last_checked_at_ts,
  last_polled_at, last_polled_at_ts,
  next_check_at, next_check_at_ts,
  recheck_requested_at, recheck_requested_at_ts,
  refused_at, refused_at_ts,
  signing_deadline, signing_deadline_ts,
  submission_started_at, submission_started_at_ts,
  updated_at, updated_at_ts
ON custody_proposals
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_custody_proposals();

ALTER TABLE custody_wallets
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON custody_wallets
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_custody_wallets();

ALTER TABLE fireblocks_csr_requests
  ADD COLUMN consumed_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN expires_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  consumed_at, consumed_at_ts,
  created_at, created_at_ts,
  expires_at, expires_at_ts
ON fireblocks_csr_requests
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_fireblocks_csr_requests();

ALTER TABLE fireblocks_signing_proposals
  ADD COLUMN cancel_requested_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN finished_at_ts TIMESTAMPTZ,
  ADD COLUMN last_polled_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  cancel_requested_at, cancel_requested_at_ts,
  created_at, created_at_ts,
  finished_at, finished_at_ts,
  last_polled_at, last_polled_at_ts,
  updated_at, updated_at_ts
ON fireblocks_signing_proposals
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_fireblocks_signing_proposals();

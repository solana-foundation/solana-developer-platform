-- See ADR 0014. Define the functions before taking table locks. If a
-- table is busy, NOWAIT rolls this module back for the runner to retry.
CREATE FUNCTION sdp_mirror_sponsorship_budget_policies()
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

CREATE FUNCTION sdp_mirror_sponsorship_budget_reservations()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.reconciled_at_ts := sdp_mirror_timestamp(
    NEW.reconciled_at, OLD.reconciled_at, OLD.reconciled_at_ts);
  NEW.redis_settled_at_ts := sdp_mirror_timestamp(
    NEW.redis_settled_at, OLD.redis_settled_at, OLD.redis_settled_at_ts);
  NEW.submitted_at_ts := sdp_mirror_timestamp(
    NEW.submitted_at, OLD.submitted_at, OLD.submitted_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_sponsorship_reconciliation_state()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

LOCK TABLE
  sponsorship_budget_policies,
  sponsorship_budget_reservations,
  sponsorship_reconciliation_state
IN ACCESS EXCLUSIVE MODE NOWAIT;

ALTER TABLE sponsorship_budget_policies
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON sponsorship_budget_policies
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_sponsorship_budget_policies();

ALTER TABLE sponsorship_budget_reservations
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN reconciled_at_ts TIMESTAMPTZ,
  ADD COLUMN redis_settled_at_ts TIMESTAMPTZ,
  ADD COLUMN submitted_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  reconciled_at, reconciled_at_ts,
  redis_settled_at, redis_settled_at_ts,
  submitted_at, submitted_at_ts,
  updated_at, updated_at_ts
ON sponsorship_budget_reservations
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_sponsorship_budget_reservations();

ALTER TABLE sponsorship_reconciliation_state
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  updated_at, updated_at_ts
ON sponsorship_reconciliation_state
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_sponsorship_reconciliation_state();

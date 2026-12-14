-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE sponsorship_reconciliation_state
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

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

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  updated_at, updated_at_ts
ON sponsorship_reconciliation_state
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_sponsorship_reconciliation_state();

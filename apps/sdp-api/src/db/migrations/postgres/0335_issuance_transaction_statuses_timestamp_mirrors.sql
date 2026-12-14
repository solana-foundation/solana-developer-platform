-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE issuance_transaction_statuses
  ADD COLUMN changed_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_issuance_transaction_statuses()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.changed_at_ts := sdp_mirror_timestamp(
    NEW.changed_at, OLD.changed_at, OLD.changed_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  changed_at, changed_at_ts
ON issuance_transaction_statuses
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_issuance_transaction_statuses();

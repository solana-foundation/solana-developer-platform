-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE earn_movements
  ADD COLUMN chain_finalized_at_ts TIMESTAMPTZ,
  ADD COLUMN confirmed_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN deposit_receipt_observed_at_ts TIMESTAMPTZ,
  ADD COLUMN reconciliation_attempted_at_ts TIMESTAMPTZ,
  ADD COLUMN settled_at_ts TIMESTAMPTZ,
  ADD COLUMN unknown_signature_observed_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_earn_movements()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.chain_finalized_at_ts := sdp_mirror_timestamp(
    NEW.chain_finalized_at, OLD.chain_finalized_at, OLD.chain_finalized_at_ts);
  NEW.confirmed_at_ts := sdp_mirror_timestamp(
    NEW.confirmed_at, OLD.confirmed_at, OLD.confirmed_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.deposit_receipt_observed_at_ts := sdp_mirror_timestamp(
    NEW.deposit_receipt_observed_at, OLD.deposit_receipt_observed_at, OLD.deposit_receipt_observed_at_ts);
  NEW.reconciliation_attempted_at_ts := sdp_mirror_timestamp(
    NEW.reconciliation_attempted_at, OLD.reconciliation_attempted_at, OLD.reconciliation_attempted_at_ts);
  NEW.settled_at_ts := sdp_mirror_timestamp(
    NEW.settled_at, OLD.settled_at, OLD.settled_at_ts);
  NEW.unknown_signature_observed_at_ts := sdp_mirror_timestamp(
    NEW.unknown_signature_observed_at, OLD.unknown_signature_observed_at, OLD.unknown_signature_observed_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  chain_finalized_at, chain_finalized_at_ts,
  confirmed_at, confirmed_at_ts,
  created_at, created_at_ts,
  deposit_receipt_observed_at, deposit_receipt_observed_at_ts,
  reconciliation_attempted_at, reconciliation_attempted_at_ts,
  settled_at, settled_at_ts,
  unknown_signature_observed_at, unknown_signature_observed_at_ts,
  updated_at, updated_at_ts
ON earn_movements
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_earn_movements();

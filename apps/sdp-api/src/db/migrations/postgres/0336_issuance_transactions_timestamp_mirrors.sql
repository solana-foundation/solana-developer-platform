-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE issuance_transactions
  ADD COLUMN authority_bookkeeping_applied_at_ts TIMESTAMPTZ,
  ADD COLUMN block_time_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN lifecycle_bookkeeping_applied_at_ts TIMESTAMPTZ,
  ADD COLUMN supply_bookkeeping_applied_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_issuance_transactions()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.authority_bookkeeping_applied_at_ts := sdp_mirror_timestamp(
    NEW.authority_bookkeeping_applied_at, OLD.authority_bookkeeping_applied_at, OLD.authority_bookkeeping_applied_at_ts);
  NEW.block_time_ts := sdp_mirror_timestamp(
    NEW.block_time, OLD.block_time, OLD.block_time_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.lifecycle_bookkeeping_applied_at_ts := sdp_mirror_timestamp(
    NEW.lifecycle_bookkeeping_applied_at, OLD.lifecycle_bookkeeping_applied_at, OLD.lifecycle_bookkeeping_applied_at_ts);
  NEW.supply_bookkeeping_applied_at_ts := sdp_mirror_timestamp(
    NEW.supply_bookkeeping_applied_at, OLD.supply_bookkeeping_applied_at, OLD.supply_bookkeeping_applied_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  authority_bookkeeping_applied_at, authority_bookkeeping_applied_at_ts,
  block_time, block_time_ts,
  created_at, created_at_ts,
  lifecycle_bookkeeping_applied_at, lifecycle_bookkeeping_applied_at_ts,
  supply_bookkeeping_applied_at, supply_bookkeeping_applied_at_ts,
  updated_at, updated_at_ts
ON issuance_transactions
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_issuance_transactions();

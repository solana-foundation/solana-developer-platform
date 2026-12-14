-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE fireblocks_csr_requests
  ADD COLUMN consumed_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN expires_at_ts TIMESTAMPTZ;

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

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  consumed_at, consumed_at_ts,
  created_at, created_at_ts,
  expires_at, expires_at_ts
ON fireblocks_csr_requests
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_fireblocks_csr_requests();

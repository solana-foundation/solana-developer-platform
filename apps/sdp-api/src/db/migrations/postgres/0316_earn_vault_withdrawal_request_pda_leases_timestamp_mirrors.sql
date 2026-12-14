-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE earn_vault_withdrawal_request_pda_leases
  ADD COLUMN expires_at_ts TIMESTAMPTZ,
  ADD COLUMN reuse_not_before_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_earn_vault_withdrawal_request_pda_leases()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.expires_at_ts := sdp_mirror_timestamp(
    NEW.expires_at, OLD.expires_at, OLD.expires_at_ts);
  NEW.reuse_not_before_ts := sdp_mirror_timestamp(
    NEW.reuse_not_before, OLD.reuse_not_before, OLD.reuse_not_before_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  expires_at, expires_at_ts,
  reuse_not_before, reuse_not_before_ts
ON earn_vault_withdrawal_request_pda_leases
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_earn_vault_withdrawal_request_pda_leases();

-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE api_key_signing_wallets
  ADD COLUMN archived_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_api_key_signing_wallets()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.archived_at_ts := sdp_mirror_timestamp(
    NEW.archived_at, OLD.archived_at, OLD.archived_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  archived_at, archived_at_ts,
  created_at, created_at_ts
ON api_key_signing_wallets
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_api_key_signing_wallets();

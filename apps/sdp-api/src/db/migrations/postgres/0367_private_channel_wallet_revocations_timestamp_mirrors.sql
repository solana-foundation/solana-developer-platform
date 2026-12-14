-- Deploy the explicit projections first. See ADR 0014 for the backfill.
-- The local Private Channels reset preserves the retry queue.
ALTER TABLE private_channel_wallet_revocations
  ADD COLUMN IF NOT EXISTS created_at_ts TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_at_ts TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION sdp_mirror_private_channel_wallet_revocations()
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

CREATE OR REPLACE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON private_channel_wallet_revocations
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_private_channel_wallet_revocations();

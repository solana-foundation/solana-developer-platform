-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE private_channel_settlement_observations
  ADD COLUMN observed_at_ts TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION sdp_mirror_private_channel_settlement_observations()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.observed_at_ts := sdp_mirror_timestamp(
    NEW.observed_at, OLD.observed_at, OLD.observed_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  observed_at, observed_at_ts
ON private_channel_settlement_observations
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_private_channel_settlement_observations();

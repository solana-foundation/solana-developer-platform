-- See ADR 0014. Define the functions before taking table locks. If a
-- table is busy, NOWAIT rolls this module back for the runner to retry.
CREATE FUNCTION sdp_mirror_dvp_leg_action_requests()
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

CREATE FUNCTION sdp_mirror_dvp_leg_funding_claims()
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

CREATE FUNCTION sdp_mirror_dvp_leg_transfer_scans()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.scanned_at_ts := sdp_mirror_timestamp(
    NEW.scanned_at, OLD.scanned_at, OLD.scanned_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_dvp_leg_transfers()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_dvp_settlement_wallets()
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

CREATE FUNCTION sdp_mirror_dvp_trades()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.close_resolution_after_ts := sdp_mirror_timestamp(
    NEW.close_resolution_after, OLD.close_resolution_after, OLD.close_resolution_after_ts);
  NEW.closed_at_ts := sdp_mirror_timestamp(
    NEW.closed_at, OLD.closed_at, OLD.closed_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.observed_at_ts := sdp_mirror_timestamp(
    NEW.observed_at, OLD.observed_at, OLD.observed_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

LOCK TABLE
  dvp_leg_action_requests,
  dvp_leg_funding_claims,
  dvp_leg_transfer_scans,
  dvp_leg_transfers,
  dvp_settlement_wallets,
  dvp_trades
IN ACCESS EXCLUSIVE MODE NOWAIT;

ALTER TABLE dvp_leg_action_requests
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON dvp_leg_action_requests
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_dvp_leg_action_requests();

ALTER TABLE dvp_leg_funding_claims
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON dvp_leg_funding_claims
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_dvp_leg_funding_claims();

ALTER TABLE dvp_leg_transfer_scans
  ADD COLUMN scanned_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  scanned_at, scanned_at_ts
ON dvp_leg_transfer_scans
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_dvp_leg_transfer_scans();

ALTER TABLE dvp_leg_transfers
  ADD COLUMN created_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts
ON dvp_leg_transfers
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_dvp_leg_transfers();

ALTER TABLE dvp_settlement_wallets
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON dvp_settlement_wallets
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_dvp_settlement_wallets();

ALTER TABLE dvp_trades
  ADD COLUMN close_resolution_after_ts TIMESTAMPTZ,
  ADD COLUMN closed_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN observed_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  close_resolution_after, close_resolution_after_ts,
  closed_at, closed_at_ts,
  created_at, created_at_ts,
  observed_at, observed_at_ts,
  updated_at, updated_at_ts
ON dvp_trades
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_dvp_trades();

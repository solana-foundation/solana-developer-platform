-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE organizations
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN deleted_at_ts TIMESTAMPTZ,
  ADD COLUMN mainnet_request_notified_at_ts TIMESTAMPTZ,
  ADD COLUMN mainnet_request_sending_at_ts TIMESTAMPTZ,
  ADD COLUMN mainnet_requested_at_ts TIMESTAMPTZ,
  ADD COLUMN onboarding_completed_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE FUNCTION sdp_mirror_organizations()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.deleted_at_ts := sdp_mirror_timestamp(
    NEW.deleted_at, OLD.deleted_at, OLD.deleted_at_ts);
  NEW.mainnet_request_notified_at_ts := sdp_mirror_timestamp(
    NEW.mainnet_request_notified_at, OLD.mainnet_request_notified_at, OLD.mainnet_request_notified_at_ts);
  NEW.mainnet_request_sending_at_ts := sdp_mirror_timestamp(
    NEW.mainnet_request_sending_at, OLD.mainnet_request_sending_at, OLD.mainnet_request_sending_at_ts);
  NEW.mainnet_requested_at_ts := sdp_mirror_timestamp(
    NEW.mainnet_requested_at, OLD.mainnet_requested_at, OLD.mainnet_requested_at_ts);
  NEW.onboarding_completed_at_ts := sdp_mirror_timestamp(
    NEW.onboarding_completed_at, OLD.onboarding_completed_at, OLD.onboarding_completed_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  deleted_at, deleted_at_ts,
  mainnet_request_notified_at, mainnet_request_notified_at_ts,
  mainnet_request_sending_at, mainnet_request_sending_at_ts,
  mainnet_requested_at, mainnet_requested_at_ts,
  onboarding_completed_at, onboarding_completed_at_ts,
  updated_at, updated_at_ts
ON organizations
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_organizations();

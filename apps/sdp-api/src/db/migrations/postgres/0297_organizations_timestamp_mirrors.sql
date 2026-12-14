-- See ADR 0014. Define the functions before taking table locks. If a
-- table is busy, NOWAIT rolls this module back for the runner to retry.
CREATE FUNCTION sdp_mirror_invitations()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.accepted_at_ts := sdp_mirror_timestamp(
    NEW.accepted_at, OLD.accepted_at, OLD.accepted_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.expires_at_ts := sdp_mirror_timestamp(
    NEW.expires_at, OLD.expires_at, OLD.expires_at_ts);
  NEW.pii_pseudonymized_at_ts := sdp_mirror_timestamp(
    NEW.pii_pseudonymized_at, OLD.pii_pseudonymized_at, OLD.pii_pseudonymized_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_organization_members()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  RETURN NEW;
END;
$$;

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

CREATE FUNCTION sdp_mirror_project_members()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_projects()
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

LOCK TABLE
  invitations,
  organization_members,
  organizations,
  project_members,
  projects
IN ACCESS EXCLUSIVE MODE NOWAIT;

ALTER TABLE invitations
  ADD COLUMN accepted_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN expires_at_ts TIMESTAMPTZ,
  ADD COLUMN pii_pseudonymized_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  accepted_at, accepted_at_ts,
  created_at, created_at_ts,
  expires_at, expires_at_ts,
  pii_pseudonymized_at, pii_pseudonymized_at_ts
ON invitations
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_invitations();

ALTER TABLE organization_members
  ADD COLUMN created_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts
ON organization_members
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_organization_members();

ALTER TABLE organizations
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN deleted_at_ts TIMESTAMPTZ,
  ADD COLUMN mainnet_request_notified_at_ts TIMESTAMPTZ,
  ADD COLUMN mainnet_request_sending_at_ts TIMESTAMPTZ,
  ADD COLUMN mainnet_requested_at_ts TIMESTAMPTZ,
  ADD COLUMN onboarding_completed_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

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

ALTER TABLE project_members
  ADD COLUMN created_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts
ON project_members
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_project_members();

ALTER TABLE projects
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON projects
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_projects();

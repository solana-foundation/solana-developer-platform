-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE invitations
  ADD COLUMN accepted_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN expires_at_ts TIMESTAMPTZ,
  ADD COLUMN pii_pseudonymized_at_ts TIMESTAMPTZ;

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

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  accepted_at, accepted_at_ts,
  created_at, created_at_ts,
  expires_at, expires_at_ts,
  pii_pseudonymized_at, pii_pseudonymized_at_ts
ON invitations
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_invitations();

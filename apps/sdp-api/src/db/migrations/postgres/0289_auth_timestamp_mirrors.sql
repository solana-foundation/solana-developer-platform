-- See ADR 0014. Define the functions before taking table locks. If a
-- table is busy, NOWAIT rolls this module back for the runner to retry.
CREATE FUNCTION sdp_mirror_allowlist()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_auth_organization_identities()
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

CREATE FUNCTION sdp_mirror_auth_user_identities()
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

CREATE FUNCTION sdp_mirror_clerk_deleted_users()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.deleted_at_ts := sdp_mirror_timestamp(
    NEW.deleted_at, OLD.deleted_at, OLD.deleted_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_users()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  RETURN NEW;
END;
$$;

LOCK TABLE
  allowlist,
  auth_organization_identities,
  auth_user_identities,
  clerk_deleted_users,
  users
IN ACCESS EXCLUSIVE MODE NOWAIT;

ALTER TABLE allowlist
  ADD COLUMN created_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts
ON allowlist
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_allowlist();

ALTER TABLE auth_organization_identities
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON auth_organization_identities
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_auth_organization_identities();

ALTER TABLE auth_user_identities
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON auth_user_identities
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_auth_user_identities();

ALTER TABLE clerk_deleted_users
  ADD COLUMN deleted_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  deleted_at, deleted_at_ts
ON clerk_deleted_users
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_clerk_deleted_users();

ALTER TABLE users
  ADD COLUMN created_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts
ON users
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_users();

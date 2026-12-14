-- Deploy the explicit projections first. See ADR 0014 for the backfill.
ALTER TABLE clerk_deleted_users
  ADD COLUMN deleted_at_ts TIMESTAMPTZ;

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

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  deleted_at, deleted_at_ts
ON clerk_deleted_users
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_clerk_deleted_users();

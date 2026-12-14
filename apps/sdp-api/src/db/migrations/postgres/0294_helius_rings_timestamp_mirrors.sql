-- See ADR 0014. Define the functions before taking table locks. If a
-- table is busy, NOWAIT rolls this module back for the runner to retry.
CREATE FUNCTION sdp_mirror_helius_rings_asset_allowlist()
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

CREATE FUNCTION sdp_mirror_helius_rings_connections()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.activated_at_ts := sdp_mirror_timestamp(
    NEW.activated_at, OLD.activated_at, OLD.activated_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.deactivated_at_ts := sdp_mirror_timestamp(
    NEW.deactivated_at, OLD.deactivated_at, OLD.deactivated_at_ts);
  NEW.last_check_at_ts := sdp_mirror_timestamp(
    NEW.last_check_at, OLD.last_check_at, OLD.last_check_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_helius_rings_events()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_helius_rings_operations()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.photon_indexed_at_ts := sdp_mirror_timestamp(
    NEW.photon_indexed_at, OLD.photon_indexed_at, OLD.photon_indexed_at_ts);
  NEW.submission_started_at_ts := sdp_mirror_timestamp(
    NEW.submission_started_at, OLD.submission_started_at, OLD.submission_started_at_ts);
  NEW.timelock_unlock_at_ts := sdp_mirror_timestamp(
    NEW.timelock_unlock_at, OLD.timelock_unlock_at, OLD.timelock_unlock_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_helius_rings_project_rings()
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

CREATE FUNCTION sdp_mirror_helius_rings_runtime_health()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.observed_at_ts := sdp_mirror_timestamp(
    NEW.observed_at, OLD.observed_at, OLD.observed_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_helius_rings_timelocks()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.released_at_ts := sdp_mirror_timestamp(
    NEW.released_at, OLD.released_at, OLD.released_at_ts);
  NEW.unlock_at_ts := sdp_mirror_timestamp(
    NEW.unlock_at, OLD.unlock_at, OLD.unlock_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_helius_rings_wallets()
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

CREATE FUNCTION sdp_mirror_helius_rings_zones()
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
  helius_rings_asset_allowlist,
  helius_rings_connections,
  helius_rings_events,
  helius_rings_operations,
  helius_rings_project_rings,
  helius_rings_runtime_health,
  helius_rings_timelocks,
  helius_rings_wallets,
  helius_rings_zones
IN ACCESS EXCLUSIVE MODE NOWAIT;

ALTER TABLE helius_rings_asset_allowlist
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON helius_rings_asset_allowlist
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_helius_rings_asset_allowlist();

ALTER TABLE helius_rings_connections
  ADD COLUMN activated_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN deactivated_at_ts TIMESTAMPTZ,
  ADD COLUMN last_check_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  activated_at, activated_at_ts,
  created_at, created_at_ts,
  deactivated_at, deactivated_at_ts,
  last_check_at, last_check_at_ts,
  updated_at, updated_at_ts
ON helius_rings_connections
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_helius_rings_connections();

ALTER TABLE helius_rings_events
  ADD COLUMN created_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts
ON helius_rings_events
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_helius_rings_events();

ALTER TABLE helius_rings_operations
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN photon_indexed_at_ts TIMESTAMPTZ,
  ADD COLUMN submission_started_at_ts TIMESTAMPTZ,
  ADD COLUMN timelock_unlock_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  photon_indexed_at, photon_indexed_at_ts,
  submission_started_at, submission_started_at_ts,
  timelock_unlock_at, timelock_unlock_at_ts,
  updated_at, updated_at_ts
ON helius_rings_operations
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_helius_rings_operations();

ALTER TABLE helius_rings_project_rings
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON helius_rings_project_rings
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_helius_rings_project_rings();

ALTER TABLE helius_rings_runtime_health
  ADD COLUMN observed_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  observed_at, observed_at_ts
ON helius_rings_runtime_health
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_helius_rings_runtime_health();

ALTER TABLE helius_rings_timelocks
  ADD COLUMN released_at_ts TIMESTAMPTZ,
  ADD COLUMN unlock_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  released_at, released_at_ts,
  unlock_at, unlock_at_ts
ON helius_rings_timelocks
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_helius_rings_timelocks();

ALTER TABLE helius_rings_wallets
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON helius_rings_wallets
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_helius_rings_wallets();

ALTER TABLE helius_rings_zones
  ADD COLUMN created_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts
ON helius_rings_zones
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_helius_rings_zones();

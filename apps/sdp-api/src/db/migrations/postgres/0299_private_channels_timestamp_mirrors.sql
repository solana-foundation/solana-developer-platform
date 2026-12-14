-- See ADR 0014. Define the functions before taking table locks. If a
-- table is busy, NOWAIT rolls this module back for the runner to retry.
CREATE OR REPLACE FUNCTION sdp_mirror_private_channel_deposits()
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

CREATE OR REPLACE FUNCTION sdp_mirror_private_channel_events()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.occurred_at_ts := sdp_mirror_timestamp(
    NEW.occurred_at, OLD.occurred_at, OLD.occurred_at_ts);
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION sdp_mirror_private_channel_instances()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.draining_at_ts := sdp_mirror_timestamp(
    NEW.draining_at, OLD.draining_at, OLD.draining_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION sdp_mirror_private_channel_memberships()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.added_at_ts := sdp_mirror_timestamp(
    NEW.added_at, OLD.added_at, OLD.added_at_ts);
  RETURN NEW;
END;
$$;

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

CREATE OR REPLACE FUNCTION sdp_mirror_private_channel_transfers()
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

CREATE OR REPLACE FUNCTION sdp_mirror_private_channel_users()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.accepted_at_ts := sdp_mirror_timestamp(
    NEW.accepted_at, OLD.accepted_at, OLD.accepted_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.disabled_at_ts := sdp_mirror_timestamp(
    NEW.disabled_at, OLD.disabled_at, OLD.disabled_at_ts);
  NEW.invited_at_ts := sdp_mirror_timestamp(
    NEW.invited_at, OLD.invited_at, OLD.invited_at_ts);
  NEW.provisioned_at_ts := sdp_mirror_timestamp(
    NEW.provisioned_at, OLD.provisioned_at, OLD.provisioned_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION sdp_mirror_private_channel_verified_wallets()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  NEW.verified_at_ts := sdp_mirror_timestamp(
    NEW.verified_at, OLD.verified_at, OLD.verified_at_ts);
  RETURN NEW;
END;
$$;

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

CREATE OR REPLACE FUNCTION sdp_mirror_private_channel_withdrawals()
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

CREATE OR REPLACE FUNCTION sdp_mirror_private_channels()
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
  private_channel_deposits,
  private_channel_events,
  private_channel_instances,
  private_channel_memberships,
  private_channel_settlement_observations,
  private_channel_transfers,
  private_channel_users,
  private_channel_verified_wallets,
  private_channel_wallet_revocations,
  private_channel_withdrawals,
  private_channels
IN ACCESS EXCLUSIVE MODE NOWAIT;

ALTER TABLE private_channel_deposits
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON private_channel_deposits
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_private_channel_deposits();

ALTER TABLE private_channel_events
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN occurred_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  occurred_at, occurred_at_ts
ON private_channel_events
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_private_channel_events();

ALTER TABLE private_channel_instances
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN draining_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  draining_at, draining_at_ts,
  updated_at, updated_at_ts
ON private_channel_instances
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_private_channel_instances();

ALTER TABLE private_channel_memberships
  ADD COLUMN added_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  added_at, added_at_ts
ON private_channel_memberships
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_private_channel_memberships();

ALTER TABLE private_channel_settlement_observations
  ADD COLUMN observed_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  observed_at, observed_at_ts
ON private_channel_settlement_observations
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_private_channel_settlement_observations();

ALTER TABLE private_channel_transfers
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON private_channel_transfers
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_private_channel_transfers();

ALTER TABLE private_channel_users
  ADD COLUMN accepted_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN disabled_at_ts TIMESTAMPTZ,
  ADD COLUMN invited_at_ts TIMESTAMPTZ,
  ADD COLUMN provisioned_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  accepted_at, accepted_at_ts,
  created_at, created_at_ts,
  disabled_at, disabled_at_ts,
  invited_at, invited_at_ts,
  provisioned_at, provisioned_at_ts,
  updated_at, updated_at_ts
ON private_channel_users
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_private_channel_users();

ALTER TABLE private_channel_verified_wallets
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ,
  ADD COLUMN verified_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts,
  verified_at, verified_at_ts
ON private_channel_verified_wallets
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_private_channel_verified_wallets();

-- The local Private Channels reset preserves the retry queue.
ALTER TABLE private_channel_wallet_revocations
  ADD COLUMN IF NOT EXISTS created_at_ts TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_at_ts TIMESTAMPTZ;

CREATE OR REPLACE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON private_channel_wallet_revocations
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_private_channel_wallet_revocations();

ALTER TABLE private_channel_withdrawals
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON private_channel_withdrawals
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_private_channel_withdrawals();

ALTER TABLE private_channels
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON private_channels
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_private_channels();

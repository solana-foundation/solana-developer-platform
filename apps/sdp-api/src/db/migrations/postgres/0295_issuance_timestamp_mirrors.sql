-- See ADR 0014. Define the functions before taking table locks. If a
-- table is busy, NOWAIT rolls this module back for the runner to retry.
CREATE FUNCTION sdp_mirror_asset_profiles()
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

CREATE FUNCTION sdp_mirror_frozen_accounts()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.frozen_at_ts := sdp_mirror_timestamp(
    NEW.frozen_at, OLD.frozen_at, OLD.frozen_at_ts);
  NEW.unfrozen_at_ts := sdp_mirror_timestamp(
    NEW.unfrozen_at, OLD.unfrozen_at, OLD.unfrozen_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_issuance_transaction_statuses()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.changed_at_ts := sdp_mirror_timestamp(
    NEW.changed_at, OLD.changed_at, OLD.changed_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_issuance_transactions()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.authority_bookkeeping_applied_at_ts := sdp_mirror_timestamp(
    NEW.authority_bookkeeping_applied_at, OLD.authority_bookkeeping_applied_at, OLD.authority_bookkeeping_applied_at_ts);
  NEW.block_time_ts := sdp_mirror_timestamp(
    NEW.block_time, OLD.block_time, OLD.block_time_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.lifecycle_bookkeeping_applied_at_ts := sdp_mirror_timestamp(
    NEW.lifecycle_bookkeeping_applied_at, OLD.lifecycle_bookkeeping_applied_at, OLD.lifecycle_bookkeeping_applied_at_ts);
  NEW.supply_bookkeeping_applied_at_ts := sdp_mirror_timestamp(
    NEW.supply_bookkeeping_applied_at, OLD.supply_bookkeeping_applied_at, OLD.supply_bookkeeping_applied_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_issued_token_extensions()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_issued_tokens()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.deployed_at_ts := sdp_mirror_timestamp(
    NEW.deployed_at, OLD.deployed_at, OLD.deployed_at_ts);
  NEW.total_supply_updated_at_ts := sdp_mirror_timestamp(
    NEW.total_supply_updated_at, OLD.total_supply_updated_at, OLD.total_supply_updated_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_kyc_wallets()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.status_changed_at_ts := sdp_mirror_timestamp(
    NEW.status_changed_at, OLD.status_changed_at, OLD.status_changed_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  NEW.verified_at_ts := sdp_mirror_timestamp(
    NEW.verified_at, OLD.verified_at, OLD.verified_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_token_allowlist_statuses()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.changed_at_ts := sdp_mirror_timestamp(
    NEW.changed_at, OLD.changed_at, OLD.changed_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_token_allowlists()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.revoked_at_ts := sdp_mirror_timestamp(
    NEW.revoked_at, OLD.revoked_at, OLD.revoked_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_wallet_asset_enrollments()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.revoked_at_ts := sdp_mirror_timestamp(
    NEW.revoked_at, OLD.revoked_at, OLD.revoked_at_ts);
  RETURN NEW;
END;
$$;

LOCK TABLE
  asset_profiles,
  frozen_accounts,
  issuance_transaction_statuses,
  issuance_transactions,
  issued_token_extensions,
  issued_tokens,
  kyc_wallets,
  token_allowlist_statuses,
  token_allowlists,
  wallet_asset_enrollments
IN ACCESS EXCLUSIVE MODE NOWAIT;

ALTER TABLE asset_profiles
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON asset_profiles
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_asset_profiles();

ALTER TABLE frozen_accounts
  ADD COLUMN frozen_at_ts TIMESTAMPTZ,
  ADD COLUMN unfrozen_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  frozen_at, frozen_at_ts,
  unfrozen_at, unfrozen_at_ts
ON frozen_accounts
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_frozen_accounts();

ALTER TABLE issuance_transaction_statuses
  ADD COLUMN changed_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  changed_at, changed_at_ts
ON issuance_transaction_statuses
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_issuance_transaction_statuses();

ALTER TABLE issuance_transactions
  ADD COLUMN authority_bookkeeping_applied_at_ts TIMESTAMPTZ,
  ADD COLUMN block_time_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN lifecycle_bookkeeping_applied_at_ts TIMESTAMPTZ,
  ADD COLUMN supply_bookkeeping_applied_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  authority_bookkeeping_applied_at, authority_bookkeeping_applied_at_ts,
  block_time, block_time_ts,
  created_at, created_at_ts,
  lifecycle_bookkeeping_applied_at, lifecycle_bookkeeping_applied_at_ts,
  supply_bookkeeping_applied_at, supply_bookkeeping_applied_at_ts,
  updated_at, updated_at_ts
ON issuance_transactions
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_issuance_transactions();

ALTER TABLE issued_token_extensions
  ADD COLUMN created_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts
ON issued_token_extensions
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_issued_token_extensions();

ALTER TABLE issued_tokens
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN deployed_at_ts TIMESTAMPTZ,
  ADD COLUMN total_supply_updated_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  deployed_at, deployed_at_ts,
  total_supply_updated_at, total_supply_updated_at_ts,
  updated_at, updated_at_ts
ON issued_tokens
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_issued_tokens();

ALTER TABLE kyc_wallets
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN status_changed_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ,
  ADD COLUMN verified_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  status_changed_at, status_changed_at_ts,
  updated_at, updated_at_ts,
  verified_at, verified_at_ts
ON kyc_wallets
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_kyc_wallets();

ALTER TABLE token_allowlist_statuses
  ADD COLUMN changed_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  changed_at, changed_at_ts
ON token_allowlist_statuses
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_token_allowlist_statuses();

ALTER TABLE token_allowlists
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN revoked_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  revoked_at, revoked_at_ts
ON token_allowlists
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_token_allowlists();

ALTER TABLE wallet_asset_enrollments
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN revoked_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  revoked_at, revoked_at_ts
ON wallet_asset_enrollments
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_wallet_asset_enrollments();

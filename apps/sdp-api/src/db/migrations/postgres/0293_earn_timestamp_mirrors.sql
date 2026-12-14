-- See ADR 0014. Define the functions before taking table locks. If a
-- table is busy, NOWAIT rolls this module back for the runner to retry.

-- Backfill assigns a mirror to itself. These existing BEFORE triggers run
-- first. A true no-op must leave pre-0123 payout keys, pre-0238 references
-- and old rate observations intact. Inserts and actual edits keep the
-- original behavior. The final zz_mirror_timestamps trigger derives only
-- native clocks, and the backfill verifies every other field before commit.

CREATE OR REPLACE FUNCTION earn_observed_payout_key() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;
  IF NEW.withdrawal_request_id IS NOT NULL THEN
    NEW.request_id := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION sync_earn_strategy_reference() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.strategy_reference IS DISTINCT FROM OLD.strategy_reference
      AND NEW.vault_address IS NOT DISTINCT FROM OLD.vault_address THEN
      NEW.vault_address := NEW.strategy_reference;
    ELSIF NEW.vault_address IS DISTINCT FROM OLD.vault_address
      AND NEW.strategy_reference IS NOT DISTINCT FROM OLD.strategy_reference THEN
      NEW.strategy_reference := NEW.vault_address;
    END IF;
  END IF;
  NEW.strategy_reference := COALESCE(NEW.strategy_reference, NEW.vault_address);
  NEW.vault_address := COALESCE(NEW.vault_address, NEW.strategy_reference);
  IF NEW.strategy_reference IS DISTINCT FROM NEW.vault_address THEN
    RAISE EXCEPTION 'Earn strategy reference conflicts with legacy reference';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION retain_earn_rate_observation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;
  IF NEW.current_apy IS NULL OR (
    NEW.current_apy IS DISTINCT FROM OLD.current_apy
    AND NEW.rate_observed_at IS NOT DISTINCT FROM OLD.rate_observed_at
  ) THEN
    NEW.rate_observed_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_earn_movements()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.chain_finalized_at_ts := sdp_mirror_timestamp(
    NEW.chain_finalized_at, OLD.chain_finalized_at, OLD.chain_finalized_at_ts);
  NEW.confirmed_at_ts := sdp_mirror_timestamp(
    NEW.confirmed_at, OLD.confirmed_at, OLD.confirmed_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.deposit_receipt_observed_at_ts := sdp_mirror_timestamp(
    NEW.deposit_receipt_observed_at, OLD.deposit_receipt_observed_at, OLD.deposit_receipt_observed_at_ts);
  NEW.reconciliation_attempted_at_ts := sdp_mirror_timestamp(
    NEW.reconciliation_attempted_at, OLD.reconciliation_attempted_at, OLD.reconciliation_attempted_at_ts);
  NEW.settled_at_ts := sdp_mirror_timestamp(
    NEW.settled_at, OLD.settled_at, OLD.settled_at_ts);
  NEW.unknown_signature_observed_at_ts := sdp_mirror_timestamp(
    NEW.unknown_signature_observed_at, OLD.unknown_signature_observed_at, OLD.unknown_signature_observed_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_earn_onboarding_customers()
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

CREATE FUNCTION sdp_mirror_earn_onboarding_documents()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_earn_onboarding_wallets()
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

CREATE FUNCTION sdp_mirror_earn_positions()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.activated_at_ts := sdp_mirror_timestamp(
    NEW.activated_at, OLD.activated_at, OLD.activated_at_ts);
  NEW.closed_at_ts := sdp_mirror_timestamp(
    NEW.closed_at, OLD.closed_at, OLD.closed_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_earn_strategies()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.catalogue_delisted_at_ts := sdp_mirror_timestamp(
    NEW.catalogue_delisted_at, OLD.catalogue_delisted_at, OLD.catalogue_delisted_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.rate_observed_at_ts := sdp_mirror_timestamp(
    NEW.rate_observed_at, OLD.rate_observed_at, OLD.rate_observed_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_earn_vault_withdrawal_request_actions()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.absent_creation_observed_at_ts := sdp_mirror_timestamp(
    NEW.absent_creation_observed_at, OLD.absent_creation_observed_at, OLD.absent_creation_observed_at_ts);
  NEW.confirmed_at_ts := sdp_mirror_timestamp(
    NEW.confirmed_at, OLD.confirmed_at, OLD.confirmed_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.last_checked_at_ts := sdp_mirror_timestamp(
    NEW.last_checked_at, OLD.last_checked_at, OLD.last_checked_at_ts);
  NEW.settled_at_ts := sdp_mirror_timestamp(
    NEW.settled_at, OLD.settled_at, OLD.settled_at_ts);
  NEW.unknown_signature_observed_at_ts := sdp_mirror_timestamp(
    NEW.unknown_signature_observed_at, OLD.unknown_signature_observed_at, OLD.unknown_signature_observed_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_earn_vault_withdrawal_request_pda_leases()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.expires_at_ts := sdp_mirror_timestamp(
    NEW.expires_at, OLD.expires_at, OLD.expires_at_ts);
  NEW.reuse_not_before_ts := sdp_mirror_timestamp(
    NEW.reuse_not_before, OLD.reuse_not_before, OLD.reuse_not_before_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_earn_vault_withdrawal_request_reservations()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.expires_at_ts := sdp_mirror_timestamp(
    NEW.expires_at, OLD.expires_at, OLD.expires_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_earn_vault_withdrawal_requests()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.cancelled_at_ts := sdp_mirror_timestamp(
    NEW.cancelled_at, OLD.cancelled_at, OLD.cancelled_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.fulfilled_at_ts := sdp_mirror_timestamp(
    NEW.fulfilled_at, OLD.fulfilled_at, OLD.fulfilled_at_ts);
  NEW.last_checked_at_ts := sdp_mirror_timestamp(
    NEW.last_checked_at, OLD.last_checked_at, OLD.last_checked_at_ts);
  NEW.next_check_at_ts := sdp_mirror_timestamp(
    NEW.next_check_at, OLD.next_check_at, OLD.next_check_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_earn_wallet_transactions()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.consumed_at_ts := sdp_mirror_timestamp(
    NEW.consumed_at, OLD.consumed_at, OLD.consumed_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_earn_wallet_withdrawal_request_transactions()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.consumed_at_ts := sdp_mirror_timestamp(
    NEW.consumed_at, OLD.consumed_at, OLD.consumed_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.release_absence_observed_at_ts := sdp_mirror_timestamp(
    NEW.release_absence_observed_at, OLD.release_absence_observed_at, OLD.release_absence_observed_at_ts);
  NEW.release_finalized_at_ts := sdp_mirror_timestamp(
    NEW.release_finalized_at, OLD.release_finalized_at, OLD.release_finalized_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

LOCK TABLE
  earn_movements,
  earn_onboarding_customers,
  earn_onboarding_documents,
  earn_onboarding_wallets,
  earn_positions,
  earn_strategies,
  earn_vault_withdrawal_request_actions,
  earn_vault_withdrawal_request_pda_leases,
  earn_vault_withdrawal_request_reservations,
  earn_vault_withdrawal_requests,
  earn_wallet_transactions,
  earn_wallet_withdrawal_request_transactions
IN ACCESS EXCLUSIVE MODE NOWAIT;

ALTER TABLE earn_movements
  ADD COLUMN chain_finalized_at_ts TIMESTAMPTZ,
  ADD COLUMN confirmed_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN deposit_receipt_observed_at_ts TIMESTAMPTZ,
  ADD COLUMN reconciliation_attempted_at_ts TIMESTAMPTZ,
  ADD COLUMN settled_at_ts TIMESTAMPTZ,
  ADD COLUMN unknown_signature_observed_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  chain_finalized_at, chain_finalized_at_ts,
  confirmed_at, confirmed_at_ts,
  created_at, created_at_ts,
  deposit_receipt_observed_at, deposit_receipt_observed_at_ts,
  reconciliation_attempted_at, reconciliation_attempted_at_ts,
  settled_at, settled_at_ts,
  unknown_signature_observed_at, unknown_signature_observed_at_ts,
  updated_at, updated_at_ts
ON earn_movements
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_earn_movements();

ALTER TABLE earn_onboarding_customers
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON earn_onboarding_customers
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_earn_onboarding_customers();

ALTER TABLE earn_onboarding_documents
  ADD COLUMN created_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts
ON earn_onboarding_documents
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_earn_onboarding_documents();

ALTER TABLE earn_onboarding_wallets
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON earn_onboarding_wallets
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_earn_onboarding_wallets();

ALTER TABLE earn_positions
  ADD COLUMN activated_at_ts TIMESTAMPTZ,
  ADD COLUMN closed_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  activated_at, activated_at_ts,
  closed_at, closed_at_ts,
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON earn_positions
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_earn_positions();

-- Earlier triggers can change clocks even on non-timestamp updates.
ALTER TABLE earn_strategies
  ADD COLUMN catalogue_delisted_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN rate_observed_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE
ON earn_strategies
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_earn_strategies();

ALTER TABLE earn_vault_withdrawal_request_actions
  ADD COLUMN absent_creation_observed_at_ts TIMESTAMPTZ,
  ADD COLUMN confirmed_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN last_checked_at_ts TIMESTAMPTZ,
  ADD COLUMN settled_at_ts TIMESTAMPTZ,
  ADD COLUMN unknown_signature_observed_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  absent_creation_observed_at, absent_creation_observed_at_ts,
  confirmed_at, confirmed_at_ts,
  created_at, created_at_ts,
  last_checked_at, last_checked_at_ts,
  settled_at, settled_at_ts,
  unknown_signature_observed_at, unknown_signature_observed_at_ts,
  updated_at, updated_at_ts
ON earn_vault_withdrawal_request_actions
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_earn_vault_withdrawal_request_actions();

ALTER TABLE earn_vault_withdrawal_request_pda_leases
  ADD COLUMN expires_at_ts TIMESTAMPTZ,
  ADD COLUMN reuse_not_before_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  expires_at, expires_at_ts,
  reuse_not_before, reuse_not_before_ts
ON earn_vault_withdrawal_request_pda_leases
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_earn_vault_withdrawal_request_pda_leases();

ALTER TABLE earn_vault_withdrawal_request_reservations
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN expires_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  expires_at, expires_at_ts
ON earn_vault_withdrawal_request_reservations
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_earn_vault_withdrawal_request_reservations();

ALTER TABLE earn_vault_withdrawal_requests
  ADD COLUMN cancelled_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN fulfilled_at_ts TIMESTAMPTZ,
  ADD COLUMN last_checked_at_ts TIMESTAMPTZ,
  ADD COLUMN next_check_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  cancelled_at, cancelled_at_ts,
  created_at, created_at_ts,
  fulfilled_at, fulfilled_at_ts,
  last_checked_at, last_checked_at_ts,
  next_check_at, next_check_at_ts,
  updated_at, updated_at_ts
ON earn_vault_withdrawal_requests
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_earn_vault_withdrawal_requests();

ALTER TABLE earn_wallet_transactions
  ADD COLUMN consumed_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  consumed_at, consumed_at_ts,
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON earn_wallet_transactions
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_earn_wallet_transactions();

ALTER TABLE earn_wallet_withdrawal_request_transactions
  ADD COLUMN consumed_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN release_absence_observed_at_ts TIMESTAMPTZ,
  ADD COLUMN release_finalized_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  consumed_at, consumed_at_ts,
  created_at, created_at_ts,
  release_absence_observed_at, release_absence_observed_at_ts,
  release_finalized_at, release_finalized_at_ts,
  updated_at, updated_at_ts
ON earn_wallet_withdrawal_request_transactions
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_earn_wallet_withdrawal_request_transactions();

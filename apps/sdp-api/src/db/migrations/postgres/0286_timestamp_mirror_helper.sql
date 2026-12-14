-- Legacy text remains authoritative until each reader and writer cuts over.
-- OLD fields are null on insert. Reuse an existing mirror on ordinary updates
-- so hot tables only parse clocks that changed or still need a backfill.
-- A malformed value stays visible in the source and blocks the parity check.
CREATE FUNCTION sdp_mirror_timestamp(
  source_text TEXT, previous_text TEXT, previous_instant TIMESTAMPTZ
) RETURNS TIMESTAMPTZ
LANGUAGE sql IMMUTABLE
AS $$
  SELECT CASE
    WHEN source_text IS NULL THEN NULL
    WHEN previous_instant IS NOT NULL AND source_text IS NOT DISTINCT FROM previous_text
      THEN previous_instant
    ELSE sdp_try_parse_timestamp(source_text)
  END;
$$;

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

-- Tenant checks on custody wallets read the wallet's own organization, project
-- and environment (0251) instead of its custody config or Connection.
--
-- 1. custody_wallets' tenant policy admits on the wallet's organization_id,
--    like every table carrying organization_id directly.
-- 2. sdp_dvp_caller_is_party matches on the wallet's organization_id.
-- 3. The Earn queued-build custody check binds the build to the wallet's
--    organization, project (skipped when the build's project is gone) and
--    environment. Its predicate lives in
--    sdp_earn_queued_build_custody_source_matches so this migration can check
--    existing builds against the same rule. The trigger now fires only when a
--    column it binds changes, so recording consumption or finality on a
--    signed build never re-runs it.
-- 4. Every existing custody build must pass the new rule, or the migration
--    fails.

SET LOCAL lock_timeout = '5s';

LOCK TABLE custody_wallets, earn_wallet_withdrawal_request_transactions
    IN ACCESS EXCLUSIVE MODE;

DROP POLICY sdp_tenant_isolation ON custody_wallets;
CREATE POLICY sdp_tenant_isolation ON custody_wallets
  USING (sdp_tenant_isolation_allows(organization_id))
  WITH CHECK (sdp_tenant_isolation_allows(organization_id));

-- The 0089 header's reasoning holds unchanged: this predicate refuses a
-- stranger on its own, and custody_wallets' policy still applies beneath it.
CREATE OR REPLACE FUNCTION sdp_dvp_caller_is_party(trade_user_a TEXT, trade_user_b TEXT)
RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT sdp_tenant_isolation_identity() = 'tenant'
     AND sdp_tenant_isolation_organization_id() IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM custody_wallets cw
       WHERE cw.public_key IN (trade_user_a, trade_user_b)
         AND cw.status = 'active'
         AND cw.organization_id = sdp_tenant_isolation_organization_id()
     )
$$;

CREATE FUNCTION sdp_earn_queued_build_custody_source_matches(
    build earn_wallet_withdrawal_request_transactions
) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM custody_wallets wallet
    LEFT JOIN earn_positions position ON position.id = build.position_id
        AND position.organization_id = build.organization_id
        AND position.environment = build.environment
        AND position.provider = build.provider
        AND position.vault_address = build.vault_address
        AND position.custody_wallet_id = build.custody_wallet_id
        AND position.token_mint = build.token_mint
        AND position.share_mint = build.share_mint
        AND (build.project_id IS NULL OR position.project_id = build.project_id)
    WHERE wallet.id = build.custody_wallet_id
        AND wallet.public_key = build.owner_address
        AND wallet.organization_id = build.organization_id
        AND (build.project_id IS NULL OR wallet.project_id = build.project_id)
        AND wallet.environment = build.environment
        AND (build.position_id IS NULL OR position.id IS NOT NULL)
  )
$$;

CREATE OR REPLACE FUNCTION sdp_earn_queued_build_custody_source() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT sdp_earn_queued_build_custody_source_matches(NEW) THEN
        RAISE foreign_key_violation USING
            CONSTRAINT = 'earn_queued_build_custody_source_fk',
            MESSAGE = 'Queued build does not match its custody source';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER earn_queued_build_custody_source ON earn_wallet_withdrawal_request_transactions;
CREATE TRIGGER earn_queued_build_custody_source
BEFORE INSERT OR UPDATE OF custody_wallet_id, owner_address, organization_id, project_id,
    environment, provider, vault_address, position_id, token_mint, share_mint
ON earn_wallet_withdrawal_request_transactions
FOR EACH ROW WHEN (NEW.custody_wallet_id IS NOT NULL)
EXECUTE FUNCTION sdp_earn_queued_build_custody_source();

DO $$
DECLARE
    mismatched_count BIGINT;
BEGIN
    SELECT COUNT(*) INTO mismatched_count
      FROM earn_wallet_withdrawal_request_transactions build
     WHERE build.custody_wallet_id IS NOT NULL
       AND NOT sdp_earn_queued_build_custody_source_matches(build);

    IF mismatched_count > 0 THEN
        RAISE EXCEPTION '% queued Earn build(s) do not match their custody wallet', mismatched_count;
    END IF;
END;
$$;

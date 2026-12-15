-- sdp:migration-mode: non-transactional
-- The deposit index (0100) excludes exits. Only observed payouts can
-- release capacity, so keep pending and unvalued exits out of this index.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_earn_movements_vault_payout
    ON earn_movements (environment, provider, vault_address, position_id)
    WHERE execution_model = 'vault_direct'
      AND direction = 'withdrawal'
      AND status = 'finalized'
      AND token_amount_settled IS NOT NULL;

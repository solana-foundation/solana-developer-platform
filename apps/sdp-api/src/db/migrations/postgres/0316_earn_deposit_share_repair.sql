-- sdp:migration-mode: non-transactional
-- The existing Kamino index (0122) covers missing debit receipts. This
-- covers missing share units without pinning a provider list in SQL.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_earn_movements_missing_deposit_shares
  ON earn_movements (environment, (reconciliation_attempted_at IS NOT NULL),
    COALESCE(reconciliation_attempted_at, settled_at), id)
  WHERE execution_model = 'vault_direct' AND direction = 'deposit'
    AND status = 'finalized' AND signature IS NOT NULL AND shares_out IS NULL;

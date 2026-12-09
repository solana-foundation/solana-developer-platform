-- sdp:migration-mode: non-transactional
-- Serve the audit page order without rewriting the signed timestamp text.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_audit_logs_org_instant_sequence
  ON audit_logs (organization_id, sdp_parse_timestamp(created_at) DESC, ledger_sequence DESC);

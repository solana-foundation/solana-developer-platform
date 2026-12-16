-- sdp:migration-mode: non-transactional
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_operation_attempts_missing_acceptance_audit
    ON operation_attempts (environment, sdp_try_parse_timestamp(execution_requested_at), id)
    WHERE execution_requested_at IS NOT NULL AND acceptance_audited_at IS NULL;

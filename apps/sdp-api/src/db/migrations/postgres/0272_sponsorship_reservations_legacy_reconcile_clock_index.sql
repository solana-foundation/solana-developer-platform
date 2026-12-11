-- sdp:migration-mode: non-transactional
-- Keep mixed-format reconciliation work separate from the canonical clock
-- range. Terminal rows awaiting Redis replay still need no age proof.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sponsorship_budget_reservations_legacy_reconcile
    ON sponsorship_budget_reservations (network, id)
    WHERE (status IN ('reserved', 'signed', 'submitted')
           OR (status IN ('committed', 'released') AND redis_settled_at IS NULL))
      AND updated_at IS DISTINCT FROM sdp_format_timestamp(sdp_try_parse_timestamp(updated_at));

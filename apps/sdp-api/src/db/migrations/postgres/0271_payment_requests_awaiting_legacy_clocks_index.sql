-- sdp:migration-mode: non-transactional
-- Keep the reconciliation fallback limited to rows outside the canonical
-- timestamp order. A NULL last check is a normal never-checked row.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payment_requests_awaiting_legacy_clocks
    ON payment_requests (id)
    WHERE status = 'awaiting_payment'
      AND (
        last_checked_at IS DISTINCT FROM sdp_format_timestamp(sdp_try_parse_timestamp(last_checked_at))
        OR created_at IS DISTINCT FROM sdp_format_timestamp(sdp_try_parse_timestamp(created_at))
      );

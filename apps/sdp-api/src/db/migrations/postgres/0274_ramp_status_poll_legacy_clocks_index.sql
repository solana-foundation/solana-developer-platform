-- sdp:migration-mode: non-transactional
-- Keep the fallback small so status pulls can use the canonical poll queue
-- index for fixed-width UTC timestamps.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payment_transfers_ramp_status_poll_legacy
  ON payment_transfers (provider, id)
  WHERE type IN ('onramp', 'offramp')
    AND status IN ('pending', 'processing', 'awaiting_payment', 'settling', 'expired')
    AND (
      provider_status_last_polled_at IS DISTINCT FROM sdp_format_timestamp(sdp_try_parse_timestamp(provider_status_last_polled_at))
      OR created_at IS DISTINCT FROM sdp_format_timestamp(sdp_try_parse_timestamp(created_at))
    );

-- sdp:migration-compat: breaking
-- Only after the native-only revision has served and expiry maintenance has
-- been retired. The old parser deliberately truncates sub-millisecond digits.
-- Refuse to discard meaningful digits, including on a concurrent legacy write.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM payment_requests
    WHERE expires_at COLLATE "C" ~ '[.][0-9]{3}0*[1-9]'
  ) THEN
    RAISE EXCEPTION 'Payment Request expiry contains sub-millisecond precision';
  END IF;
END;
$$;

-- Validate in a separate transaction to keep the metadata lock brief. Retain
-- the wire bounds and exact millisecond precision after removing the mirror.
ALTER TABLE payment_requests
  ADD CONSTRAINT payment_request_expiry_exact CHECK (
    expires_at_ts IS NOT DISTINCT FROM sdp_parse_timestamp(expires_at)
    AND (expires_at IS NULL OR expires_at COLLATE "C" !~ '[.][0-9]{3}0*[1-9]')
  ) NOT VALID,
  ADD CONSTRAINT payment_request_expiry_wire CHECK (
    expires_at_ts IS NULL OR (
      expires_at_ts >= TIMESTAMPTZ '0001-01-01 00:00:00+00 BC'
      AND expires_at_ts < TIMESTAMPTZ '10000-01-01 00:00:00+00'
      AND expires_at_ts = date_trunc('milliseconds', expires_at_ts, 'UTC')
    )
  ) NOT VALID;

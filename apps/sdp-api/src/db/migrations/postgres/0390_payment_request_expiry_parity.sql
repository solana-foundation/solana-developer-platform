-- Run payment-expiry-check on the previous release first. Both pending and
-- mismatched must be zero. Protect new writes before scanning existing rows
-- under the weaker lock of VALIDATE CONSTRAINT in the next transaction.
-- Use the 0269 partial index to stop before installing a write constraint
-- that would block unrelated updates on requests still awaiting backfill.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM payment_requests
    WHERE expires_at IS NOT NULL AND expires_at_ts IS NULL
  ) THEN
    RAISE EXCEPTION 'Finish the Payment Request expiry backfill before cutover';
  END IF;

  -- NOT VALID also checks edits to old rows. Refuse a bad historical row
  -- before installing it so even unrelated edits can continue on rollback.
  IF EXISTS (
    SELECT 1 FROM payment_requests
    WHERE expires_at_ts IS DISTINCT FROM sdp_try_parse_timestamp(expires_at)
       OR expires_at_ts < TIMESTAMPTZ '0001-01-01 00:00:00+00 BC'
       OR expires_at_ts >= TIMESTAMPTZ '10000-01-01 00:00:00+00'
  ) THEN
    RAISE EXCEPTION 'Reconcile Payment Request expiry mismatches before cutover';
  END IF;
END;
$$;

ALTER TABLE payment_requests ADD CONSTRAINT payment_request_expiry_matches
  CHECK (
    expires_at_ts IS NOT DISTINCT FROM sdp_parse_timestamp(expires_at)
    AND (expires_at_ts IS NULL OR (
      expires_at_ts >= TIMESTAMPTZ '0001-01-01 00:00:00+00 BC'
      AND expires_at_ts < TIMESTAMPTZ '10000-01-01 00:00:00+00'
    ))
  ) NOT VALID;

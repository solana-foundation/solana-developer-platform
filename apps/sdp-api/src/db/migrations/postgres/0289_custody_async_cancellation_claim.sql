ALTER TABLE custody_async_transactions
  ADD COLUMN cancel_state TEXT NOT NULL DEFAULT 'not_requested',
  ADD COLUMN cancel_attempt INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN cancel_requested_at TIMESTAMPTZ;
ALTER TABLE custody_async_transactions ADD CONSTRAINT custody_async_cancellation_state_check
  CHECK (cancel_state IN ('not_requested','requested','acknowledged','declined','ambiguous')
    AND cancel_attempt >= 0
    AND ((cancel_state = 'not_requested') = (cancel_requested_at IS NULL))) NOT VALID;

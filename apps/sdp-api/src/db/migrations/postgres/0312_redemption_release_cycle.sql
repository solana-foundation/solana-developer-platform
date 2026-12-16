-- Only new release builds can start a release after the consent check.
ALTER TABLE earn_wallet_withdrawal_request_transactions
    ADD COLUMN release_amount text,
    ADD COLUMN release_creation_signature text,
    ADD COLUMN release_created_at timestamptz;

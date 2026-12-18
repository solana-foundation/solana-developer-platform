-- A null mode preserves the existing provider-directed behavior during rollout.
ALTER TABLE custody_wallets
    ADD COLUMN signing_mode text,
    ADD COLUMN privy_owner_id text;
ALTER TABLE custody_wallets ADD CONSTRAINT custody_wallet_signing_mode_check CHECK (
    (signing_mode IS NULL AND privy_owner_id IS NULL)
    OR (signing_mode IS NOT NULL AND custody_connection_id IS NOT NULL AND provider IS NOT DISTINCT FROM 'privy' AND (
        (signing_mode = 'automated' AND privy_owner_id IS NULL)
        OR (signing_mode = 'approval_required' AND purpose IS NOT DISTINCT FROM 'transfer' AND
            privy_owner_id IS NOT NULL AND length(privy_owner_id) > 0)
    ))
) NOT VALID;

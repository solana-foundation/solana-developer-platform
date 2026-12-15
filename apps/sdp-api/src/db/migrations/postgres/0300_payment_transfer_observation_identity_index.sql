-- sdp:migration-mode: non-transactional
-- One observed row per movement: a replayed scan inserts nothing, and two
-- identical transfers in one transaction keep their own instruction positions.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_payment_transfers_observation_identity
    ON payment_transfers (
        custody_wallet_id,
        signature,
        instruction_index,
        (COALESCE(inner_instruction_index, -1))
    )
    WHERE observed_at IS NOT NULL;

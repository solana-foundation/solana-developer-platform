-- sdp:migration-mode: non-transactional
-- One observed row per movement in a project: a replayed scan inserts nothing,
-- two identical transfers in one transaction keep their own instruction
-- positions, and two custody wallets of the project at one address (two
-- connections to one key) record a movement into it once. The project, not the
-- custody wallet, is the scope.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_payment_transfers_observation_identity
    ON payment_transfers (
        project_id,
        signature,
        instruction_index,
        (COALESCE(inner_instruction_index, -1))
    )
    WHERE observed_at IS NOT NULL;

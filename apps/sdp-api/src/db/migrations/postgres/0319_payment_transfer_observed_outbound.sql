-- The deposit sync also records sends from a project wallet signed outside SDP, as
-- outbound observed rows (ADR 0015). The shape check now admits either direction.
-- The previous revision writes only inbound observed rows, which both checks admit.
-- NOT VALID, as in 0305: existing rows already pass, and no scan holds the lock.
ALTER TABLE payment_transfers
    DROP CONSTRAINT IF EXISTS payment_transfers_observation_shape_check,
    ADD CONSTRAINT payment_transfers_observation_shape_check
    CHECK (
        (observed_at IS NULL AND instruction_index IS NULL AND inner_instruction_index IS NULL)
        OR (
            observed_at IS NOT NULL
            -- Explicit: a null index makes the comparison null, which a CHECK accepts.
            AND instruction_index IS NOT NULL
            AND instruction_index >= 0
            AND (inner_instruction_index IS NULL OR inner_instruction_index >= 0)
            AND custody_wallet_id IS NOT NULL
            AND signature IS NOT NULL
            AND direction IN ('inbound', 'outbound')
        )
    ) NOT VALID;

-- Deposits into a project wallet that SDP did not send are recorded in
-- payment_transfers (ADR 0015). An observed row names the instruction that
-- moved the funds, so two transfers in one transaction stay two rows.
ALTER TABLE payment_transfers
    ADD COLUMN IF NOT EXISTS observed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS instruction_index INTEGER,
    ADD COLUMN IF NOT EXISTS inner_instruction_index INTEGER;

ALTER TABLE payment_transfers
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
            AND direction = 'inbound'
        )
    ) NOT VALID;

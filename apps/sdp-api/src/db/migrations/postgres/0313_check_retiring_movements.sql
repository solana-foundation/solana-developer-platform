-- The next API no longer recognizes these movement ids. An unknown project
-- stop would fail admission for *every* start, even an ordinary payment.
-- Check before cutover while the old operator command and workers still exist.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM projects
        WHERE disabled_movements && ARRAY[
            'helius_rings.operation_start', 'helius_rings.bring_up',
            'private_channels.session', 'private_channels.deposit', 'private_channels.transfer'
        ]
    ) THEN
        RAISE EXCEPTION 'Retired movement controls remain. Clear only those stops with movement:control before upgrading.';
    END IF;
END;
$$;

-- Disable both features on the previous API and cron revisions and drain
-- them first. Keep these checks until the tables are dropped, including on
-- rollback. DDL waits for prior writers. In this same transaction the checks
-- below see their commits and a failed preflight rolls back every constraint.
-- Only the retired tables take DDL locks. They are expected to be empty.
ALTER TABLE private_channel_deposits ADD CONSTRAINT retired_channel_deposits
    CHECK (status IN ('confirmed', 'settled', 'failed')) NOT VALID;
ALTER TABLE private_channel_withdrawals ADD CONSTRAINT retired_channel_withdrawals
    CHECK (status IN ('settled', 'failed')) NOT VALID;
ALTER TABLE private_channel_transfers ADD CONSTRAINT retired_channel_transfers
    CHECK (status IN ('confirmed', 'failed')) NOT VALID;
ALTER TABLE helius_rings_operations ADD CONSTRAINT retired_rings_operations
    CHECK (state IN ('completed', 'voided')
        OR (state = 'failed' AND signed_transaction IS NULL
            AND outer_tx_signature IS NULL AND submission_started_at IS NULL)) NOT VALID;
ALTER TABLE private_channel_users ADD CONSTRAINT retired_channel_credentials
    CHECK (spc_credential_ciphertext IS NULL) NOT VALID;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM private_channel_deposits WHERE status IN ('pending', 'submitted'))
       OR EXISTS (SELECT 1 FROM private_channel_withdrawals WHERE status NOT IN ('settled', 'failed'))
       OR EXISTS (SELECT 1 FROM private_channel_transfers WHERE status IN ('pending', 'submitted'))
       OR EXISTS (
           SELECT 1 FROM helius_rings_operations
           WHERE state NOT IN ('completed', 'voided')
             AND (state <> 'failed' OR signed_transaction IS NOT NULL
                  OR outer_tx_signature IS NOT NULL OR submission_started_at IS NOT NULL)
       )
    THEN
        RAISE EXCEPTION 'Reconcile outstanding Private Channels or Rings operations before removing the workers.';
    END IF;

    IF EXISTS (SELECT 1 FROM private_channel_users WHERE spc_credential_ciphertext IS NOT NULL) THEN
        RAISE EXCEPTION 'Revoke and erase stored Private Channels credentials before removing the erasure job.';
    END IF;
END;
$$;

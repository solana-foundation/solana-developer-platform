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

    IF EXISTS (SELECT 1 FROM private_channel_deposits WHERE status IN ('pending', 'submitted'))
       OR EXISTS (SELECT 1 FROM private_channel_withdrawals WHERE status NOT IN ('settled', 'failed'))
       OR EXISTS (SELECT 1 FROM private_channel_transfers WHERE status IN ('pending', 'submitted'))
       OR EXISTS (
           SELECT 1 FROM helius_rings_operations
           WHERE state NOT IN ('completed', 'voided')
             AND (signed_transaction IS NOT NULL OR outer_tx_signature IS NOT NULL OR submission_started_at IS NOT NULL)
       )
    THEN
        RAISE EXCEPTION 'Reconcile outstanding Private Channels or signed Rings operations before removing the workers.';
    END IF;
END;
$$;

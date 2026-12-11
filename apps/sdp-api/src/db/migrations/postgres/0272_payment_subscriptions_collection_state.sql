-- Collection state for direct subscriptions (PRO-2493), mirroring 0184 on recurring payments.
-- `paused_reason` says why SDP paused a direct subscription: `failed_attempts` when one due
-- period failed too many times, `custody_policy_refused` when the puller wallet's custody policy
-- refused to sign, `custody_approval_required` when the puller's signing kept running out of time
-- waiting for a person to approve, `destination_unavailable` when the plan's destination left the
-- address book.
-- A reason is set only while the subscription is `paused`; a subscription a recurring payment owns
-- can be `paused` with its reason on the recurring row, and this column stays null for it.
-- `recurring_owned` marks a subscription a recurring payment created, set in the insert itself.
-- `failed_collection_attempts` counts the current due period's failed collections.
-- `last_reconciled_at` is when SDP last read the subscription's delegation from chain.
-- The nullable columns rewrite nothing, and a constant default is stored in the catalog, so the
-- counter rewrites nothing either. The check goes on NOT VALID; 0275 validates it.
ALTER TABLE payment_subscriptions
    ADD COLUMN paused_reason TEXT,
    ADD COLUMN failed_collection_attempts INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN last_reconciled_at TIMESTAMPTZ,
    ADD COLUMN recurring_owned BOOLEAN NOT NULL DEFAULT false,
    ADD CONSTRAINT payment_subscriptions_paused_reason_check
        CHECK (paused_reason IN (
            'failed_attempts',
            'custody_policy_refused',
            'custody_approval_required',
            'destination_unavailable'
        )) NOT VALID,
    ADD CONSTRAINT payment_subscriptions_paused_reason_status_check
        CHECK (paused_reason IS NULL OR status = 'paused') NOT VALID;

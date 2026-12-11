-- Explicit in-flight statuses for direct subscriptions (PRO-2493), widened here one release
-- before anything writes them, so every reader knows a value before a row can hold it.
-- `activating`: SDP has claimed a draft plan while custody signs `createPlan`; no send is saved.
-- `activation_sent`: the claimed plan saved its `createPlan` send, which may land.
-- `authorizing`: a subscriber submitted their authorize transaction through SDP; it has not
-- settled. `sent`: a collection attempt was broadcast and has not settled.
-- Each check is dropped and added again NOT VALID, so the add takes no blocking scan; 0277
-- validates them.
ALTER TABLE payment_subscription_plans
    DROP CONSTRAINT IF EXISTS payment_subscription_plans_status_check,
    ADD CONSTRAINT payment_subscription_plans_status_check
        CHECK (status IN ('draft', 'activating', 'activation_sent', 'active', 'archived'))
        NOT VALID;

ALTER TABLE payment_subscriptions
    DROP CONSTRAINT IF EXISTS payment_subscriptions_status_check,
    ADD CONSTRAINT payment_subscriptions_status_check
        CHECK (status IN (
            'pending_authorization',
            'authorizing',
            'active',
            'paused',
            'canceling',
            'canceled',
            'expired'
        )) NOT VALID;

ALTER TABLE payment_subscription_collection_attempts
    DROP CONSTRAINT IF EXISTS payment_subscription_collection_attempts_status_check,
    ADD CONSTRAINT payment_subscription_collection_attempts_status_check
        CHECK (status IN ('pending', 'processing', 'sent', 'confirmed', 'failed', 'skipped'))
        NOT VALID;

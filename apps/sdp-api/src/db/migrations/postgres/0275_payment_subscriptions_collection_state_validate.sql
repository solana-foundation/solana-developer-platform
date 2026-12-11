-- Validates 0271's and 0272's constraints in a later migration, so the scans run without the
-- lock that adding them would hold.
ALTER TABLE payment_subscription_plans
    VALIDATE CONSTRAINT payment_subscription_plans_destination_one_check;
ALTER TABLE payment_subscription_plans
    VALIDATE CONSTRAINT payment_subscription_plans_destination_counterparty_account_fk;
ALTER TABLE payment_subscriptions VALIDATE CONSTRAINT payment_subscriptions_paused_reason_check;
ALTER TABLE payment_subscriptions
    VALIDATE CONSTRAINT payment_subscriptions_paused_reason_status_check;

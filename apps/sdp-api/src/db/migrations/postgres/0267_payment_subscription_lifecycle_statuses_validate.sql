-- Validates 0266's status checks in a later migration, so the scans run without the lock that
-- adding them would hold.
ALTER TABLE payment_subscription_plans VALIDATE CONSTRAINT payment_subscription_plans_status_check;
ALTER TABLE payment_subscriptions VALIDATE CONSTRAINT payment_subscriptions_status_check;
ALTER TABLE payment_subscription_collection_attempts
    VALIDATE CONSTRAINT payment_subscription_collection_attempts_status_check;

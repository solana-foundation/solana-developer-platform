-- Direct subscription plans (PRO-2493): `activation_claimed_at` is held from just before the owner
-- wallet signs `createPlan` until the send is saved, so two activations never both ask custody to
-- sign; a claim older than the custody signing bound is taken over. Its own migration because 0255
-- may already be applied where this one is not. Nullable with no default, so the add rewrites
-- nothing.
ALTER TABLE payment_subscription_plans
    ADD COLUMN activation_claimed_at TEXT;

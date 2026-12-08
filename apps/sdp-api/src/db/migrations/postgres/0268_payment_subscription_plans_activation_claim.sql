-- Direct subscription plans (PRO-2493): `activation_claimed_at` is when SDP claimed a draft into
-- `activating`, just before the owner wallet signs `createPlan`, so two activations never both ask
-- custody to sign. It stays as evidence while the plan is `activating`: a claim older than 15
-- minutes, which outlasts the custody signing bound, is taken over when no send was saved, and
-- otherwise settled by the reconciler from the chain. Its own migration because 0261 may already
-- be applied where this one is not. Nullable with no default, so the add rewrites nothing.
ALTER TABLE payment_subscription_plans
    ADD COLUMN activation_claimed_at TEXT;

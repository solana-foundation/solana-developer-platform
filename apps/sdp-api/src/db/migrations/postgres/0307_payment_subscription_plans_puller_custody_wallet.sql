-- The custody wallet that collects a direct plan (PRO-2493), saved when an activation claims the
-- plan and fixed once it is active.
-- Money admission matches every collection's signer against it, as it matches a recurring
-- payment's signer against `source_custody_wallet_id`. Nullable with no default, so the add
-- rewrites nothing; recurring payments never write it.
ALTER TABLE payment_subscription_plans ADD COLUMN puller_custody_wallet_id TEXT;

-- Direct plans an activation claimed before this column existed get their collector here: the due
-- scan and the collect route read only this column, and an active plan is never claimed again.
-- It is the one active custody wallet the plan named as its puller, with the address activation
-- put on chain; a plan with no such wallet, or more than one, stays as it was. `updated_at` is
-- unchanged: the plan's terms did not move.
UPDATE payment_subscription_plans plan
   SET puller_custody_wallet_id = (
         SELECT w.id
           FROM custody_wallets w
          WHERE w.organization_id = plan.organization_id
            AND w.project_id = plan.project_id
            AND w.wallet_id = plan.puller_wallet_id
            AND w.public_key = plan.puller_address
            AND w.status = 'active')
 WHERE plan.puller_custody_wallet_id IS NULL
   AND plan.status IN ('activating', 'activation_sent', 'active')
   AND plan.puller_wallet_id IS NOT NULL
   AND plan.puller_address IS NOT NULL
   AND plan.puller_address <> plan.owner_address
   AND NOT EXISTS (
         SELECT 1 FROM payment_recurring_payments owner WHERE owner.plan_id = plan.id)
   AND (SELECT count(*)
          FROM custody_wallets w
         WHERE w.organization_id = plan.organization_id
           AND w.project_id = plan.project_id
           AND w.wallet_id = plan.puller_wallet_id
           AND w.public_key = plan.puller_address
           AND w.status = 'active') = 1;

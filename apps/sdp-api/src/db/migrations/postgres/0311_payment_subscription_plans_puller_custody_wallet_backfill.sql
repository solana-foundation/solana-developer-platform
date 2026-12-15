-- Fills the collector wallet (0305) for direct plans an activation claimed before 0305 existed
-- (PRO-2493). The due scan and the collect route read only `puller_custody_wallet_id`, and an
-- active plan is never claimed again, so such a plan would never collect. Its collector is the
-- active custody wallet the plan named as its puller, with the address activation put on chain;
-- a plan whose puller matches no active wallet, or more than one, stays as it was. Recurring
-- payments never write the column. `updated_at` is unchanged: the plan's terms did not move.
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

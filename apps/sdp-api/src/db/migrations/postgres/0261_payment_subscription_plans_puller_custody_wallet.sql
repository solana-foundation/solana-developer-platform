-- The custody wallet that collects a direct plan (PRO-2493), fixed when the plan is activated.
-- Money admission matches every collection's signer against it, as it matches a recurring
-- payment's signer against `source_custody_wallet_id`. Nullable with no default, so the add
-- rewrites nothing; recurring payments never write it.
ALTER TABLE payment_subscription_plans ADD COLUMN puller_custody_wallet_id TEXT;

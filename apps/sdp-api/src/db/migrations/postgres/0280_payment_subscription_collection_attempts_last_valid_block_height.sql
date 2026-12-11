-- The expiry of the blockhash a direct subscription's collection was signed with (PRO-2493),
-- saved with its signature before the send. Recovery reads it to prove a send that has no record
-- on chain can never land before it records the period failed, as a recurring payment's transfer
-- row does. Nullable with no default, so the add rewrites nothing; recurring payments never write
-- it.
ALTER TABLE payment_subscription_collection_attempts ADD COLUMN last_valid_block_height NUMERIC;

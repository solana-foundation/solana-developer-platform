-- Direct subscription plans (PRO-2493). A plan becomes `active` only after SDP sends
-- `createPlan` and reads the plan account back with the expected terms, so the row keeps the
-- send's signature and blockhash window (for recovery after a crash between send and read) and
-- the chain's `terms.createdAt`, which every later subscribe must name. The destination is an
-- address-book entry: an active counterparty account or one of the organization's wallets (its
-- public wallet id, like owner_wallet_id), never both. Recurring payments write none of these
-- columns. `recurring_owned` marks a plan a recurring payment created, set in the insert itself, so
-- the direct routes never see it in the moment before the recurring payment links it.
-- The new columns are nullable or have a constant default, so the add rewrites nothing. The check
-- and the foreign key go on NOT VALID so the add takes no blocking scan; 0275 validates them.
ALTER TABLE payment_subscription_plans
    ADD COLUMN destination_counterparty_account_id TEXT,
    ADD COLUMN destination_wallet_id TEXT,
    ADD COLUMN program_plan_created_at TEXT,
    ADD COLUMN activation_signature TEXT,
    ADD COLUMN activation_last_valid_block_height NUMERIC,
    ADD COLUMN activated_at TIMESTAMPTZ,
    ADD COLUMN recurring_owned BOOLEAN NOT NULL DEFAULT false,
    ADD CONSTRAINT payment_subscription_plans_destination_one_check
        CHECK (num_nonnulls(destination_counterparty_account_id, destination_wallet_id) <= 1)
        NOT VALID,
    ADD CONSTRAINT payment_subscription_plans_destination_counterparty_account_fk
        FOREIGN KEY (destination_counterparty_account_id) REFERENCES counterparty_accounts(id)
        ON DELETE RESTRICT NOT VALID;

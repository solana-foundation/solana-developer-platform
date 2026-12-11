-- Transactions SDP builds for a direct subscription's external subscriber to sign (PRO-2493):
-- authorize (init authority + subscribe), cancel and resume. SDP keeps the unsigned bytes, and
-- submit compares the signed transaction's MESSAGE bytes with them before SDP adds the sponsor's
-- fee-payer signature and broadcasts, so a signer cannot change the fee payer, blockhash or
-- instructions. A submit claims a `built` row as `submitting` before the sponsor signs and records
-- it `submitted` with the signed bytes. A build is live while `built` or `submitting`, until its
-- blockhash expires; a subscription has at most one live build per operation. Instants are
-- timestamptz at millisecond precision, the precision the API reads back, so a value read from a
-- row matches it again in an update guard.
CREATE TABLE payment_subscription_prepared_transactions (
    id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    subscription_id TEXT NOT NULL REFERENCES payment_subscriptions(id) ON DELETE CASCADE,
    operation TEXT NOT NULL CHECK (operation IN ('authorize', 'cancel', 'resume')),
    subscriber_address TEXT NOT NULL,
    fee_payer TEXT NOT NULL,
    unsigned_transaction TEXT NOT NULL,
    last_valid_block_height NUMERIC NOT NULL,
    status TEXT NOT NULL DEFAULT 'built' CHECK (status IN (
        'built', 'submitting', 'submitted', 'confirmed', 'failed', 'expired'
    )),
    signed_transaction TEXT,
    signature TEXT,
    request_id TEXT,
    error TEXT,
    created_by TEXT,
    initiated_by_key_id TEXT,
    submitted_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', now()),
    CONSTRAINT payment_subscription_prepared_transactions_submitted_check
        CHECK (status IN ('built', 'submitting', 'expired')
            OR (signed_transaction IS NOT NULL AND signature IS NOT NULL))
);
CREATE UNIQUE INDEX idx_payment_subscription_prepared_transactions_live
    ON payment_subscription_prepared_transactions (subscription_id, operation)
    WHERE status IN ('built', 'submitting');
CREATE UNIQUE INDEX idx_payment_subscription_prepared_transactions_signature
    ON payment_subscription_prepared_transactions (signature)
    WHERE signature IS NOT NULL;
CREATE UNIQUE INDEX idx_payment_subscription_prepared_transactions_request
    ON payment_subscription_prepared_transactions (organization_id, project_id, request_id)
    WHERE request_id IS NOT NULL;
CREATE INDEX idx_payment_subscription_prepared_transactions_pending
    ON payment_subscription_prepared_transactions (updated_at, id)
    WHERE status = 'submitted';
ALTER TABLE payment_subscription_prepared_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_subscription_prepared_transactions FORCE ROW LEVEL SECURITY;
CREATE POLICY sdp_tenant_isolation ON payment_subscription_prepared_transactions
    USING (sdp_tenant_isolation_allows(organization_id))
    WITH CHECK (sdp_tenant_isolation_allows(organization_id));

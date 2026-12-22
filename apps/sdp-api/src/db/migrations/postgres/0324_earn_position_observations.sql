-- Sparse balance observations for proportional accounting. A value change
-- alone never writes a row. A later receipt can supersede a balance inference.
CREATE TABLE earn_position_observations (
    organization_id TEXT NOT NULL,
    environment TEXT NOT NULL,
    position_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    observed_at TIMESTAMPTZ NOT NULL,
    -- Next read must cover every bank used for this observation.
    newest_slot BIGINT NOT NULL CHECK (newest_slot >= 0),
    shares TEXT NOT NULL CHECK (shares ~ '^[0-9]+([.][0-9]+)?$'),
    intermediate_mint TEXT,
    intermediate_amount TEXT NOT NULL CHECK (intermediate_amount ~ '^[0-9]+([.][0-9]+)?$'),
    PRIMARY KEY (position_id, observed_at),
    FOREIGN KEY (position_id, organization_id, environment, provider)
        REFERENCES earn_positions (id, organization_id, environment, provider)
        ON DELETE CASCADE
);

ALTER TABLE earn_position_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE earn_position_observations FORCE ROW LEVEL SECURITY;
CREATE POLICY sdp_tenant_isolation ON earn_position_observations
    USING (sdp_tenant_isolation_allows(organization_id))
    WITH CHECK (sdp_tenant_isolation_allows(organization_id));

-- Preserve the balance immediately before escrow or delegation. A separate
-- record keeps the request table's prepared SELECT * row type unchanged.
CREATE TABLE earn_request_balances (
    request_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    environment TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    receipt_slot BIGINT CHECK (receipt_slot >= 0),
    closing_slot BIGINT CHECK (closing_slot >= 0),
    units_before TEXT CHECK (units_before ~ '^[0-9]+([.][0-9]+)?$'),
    CHECK (units_before IS NOT NULL OR receipt_slot IS NOT NULL OR closing_slot IS NOT NULL),
    FOREIGN KEY (request_id, organization_id, environment)
        REFERENCES earn_vault_withdrawal_requests (id, organization_id, environment)
        ON DELETE CASCADE
);
ALTER TABLE earn_request_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE earn_request_balances FORCE ROW LEVEL SECURITY;
CREATE POLICY sdp_tenant_isolation ON earn_request_balances
    USING (sdp_tenant_isolation_allows(organization_id))
    WITH CHECK (sdp_tenant_isolation_allows(organization_id));

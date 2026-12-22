-- What each landed transaction paid the network, from the receipt settlement
-- already reads. An attempt signs one transaction, so it has at most one row. No
-- row means the fee is unknown, never zero. Beside operation_attempts, not on it,
-- for the reason 0320 gives.
CREATE TABLE operation_attempt_network_fees (
    attempt_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    environment TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    -- The external wallet that signed. NULL for a custody wallet.
    owner_address TEXT,
    fee_mode TEXT NOT NULL CHECK (fee_mode IN ('wallet', 'partner', 'sponsored')),
    fee_payer TEXT NOT NULL,
    lamports BIGINT NOT NULL CHECK (lamports >= 0),
    -- The block time, or the write time while the RPC has not dated the block.
    landed_at TIMESTAMPTZ NOT NULL,
    FOREIGN KEY (attempt_id, organization_id, project_id, environment)
        REFERENCES operation_attempts (id, organization_id, project_id, environment)
        ON DELETE CASCADE
);

-- Reports total a project over a period.
CREATE INDEX operation_attempt_network_fees_project_landed
    ON operation_attempt_network_fees (organization_id, project_id, environment, landed_at)
    WHERE status = 'active';

ALTER TABLE operation_attempt_network_fees ENABLE ROW LEVEL SECURITY;
ALTER TABLE operation_attempt_network_fees FORCE ROW LEVEL SECURITY;
CREATE POLICY sdp_tenant_isolation ON operation_attempt_network_fees
    USING (sdp_tenant_isolation_allows(organization_id))
    WITH CHECK (sdp_tenant_isolation_allows(organization_id));

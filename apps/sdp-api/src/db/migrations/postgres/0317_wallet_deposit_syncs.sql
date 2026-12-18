-- One row per wallet address of a project: where its deposit scan stands,
-- whether a reader wants it fresh, and which worker holds it. Every custody
-- wallet of the project at the address (two connections to one key) shares the
-- row, so they never keep two scans of one address.
CREATE TABLE wallet_deposit_syncs (
    organization_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
    -- The wallet address the row scans.
    address TEXT NOT NULL CHECK (LENGTH(address) BETWEEN 32 AND 44),
    -- Per scanned address: the last signature read through, and an unfinished
    -- interval's newest signature and continuation.
    scan JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- unread: no full read yet; reading: a later interval is part read; read:
    -- the last sync read every interval through.
    status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'reading', 'read')),
    wanted_at TIMESTAMPTZ,
    -- A chain change that found the address held or backing off: the next claim
    -- reads it again, and clears this.
    woken_at TIMESTAMPTZ,
    synced_at TIMESTAMPTZ,
    lease_token TEXT,
    lease_until TIMESTAMPTZ,
    failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
    retry_at TIMESTAMPTZ,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, project_id, address),
    CHECK ((lease_token IS NULL) = (lease_until IS NULL)),
    FOREIGN KEY (project_id, organization_id) REFERENCES projects (id, organization_id)
        ON DELETE CASCADE
);

-- The claim filters by environment and takes the oldest sync first.
CREATE INDEX wallet_deposit_syncs_due_idx
    ON wallet_deposit_syncs (environment, synced_at NULLS FIRST);
CREATE INDEX wallet_deposit_syncs_project_idx
    ON wallet_deposit_syncs (project_id);

ALTER TABLE wallet_deposit_syncs ENABLE ROW LEVEL SECURITY;
ALTER TABLE wallet_deposit_syncs FORCE ROW LEVEL SECURITY;
CREATE POLICY sdp_tenant_isolation ON wallet_deposit_syncs
    USING (sdp_tenant_isolation_allows(organization_id))
    WITH CHECK (sdp_tenant_isolation_allows(organization_id));

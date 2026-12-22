-- Older revisions read operations.intent through a strict schema.
ALTER TABLE operations ADD COLUMN sponsor_fees boolean;

-- Serving revisions have prepared SELECT * and RETURNING * on operation_attempts.
-- Keep their row type unchanged. One immutable owner authorization belongs to
-- one fenced action. Advance its stage in the same transaction as the signed outbox.
CREATE TABLE operation_attempt_owner_signatures (
    attempt_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    environment TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    stage TEXT NOT NULL CHECK (stage IN ('owner_signed', 'sponsored')),
    owner_signed_transaction TEXT NOT NULL CHECK (length(owner_signed_transaction) > 0),
    FOREIGN KEY (attempt_id, organization_id, project_id, environment)
        REFERENCES operation_attempts (id, organization_id, project_id, environment)
        ON DELETE CASCADE
);

ALTER TABLE operation_attempt_owner_signatures ENABLE ROW LEVEL SECURITY;
ALTER TABLE operation_attempt_owner_signatures FORCE ROW LEVEL SECURITY;
CREATE POLICY sdp_tenant_isolation ON operation_attempt_owner_signatures
    USING (sdp_tenant_isolation_allows(organization_id))
    WITH CHECK (sdp_tenant_isolation_allows(organization_id));

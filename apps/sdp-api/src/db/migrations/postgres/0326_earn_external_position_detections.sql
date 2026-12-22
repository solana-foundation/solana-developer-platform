-- Keep only a tenant-scoped digest for telemetry. A detection never creates
-- an Earn position, a labelable customer, or a claim on the holding.
CREATE TABLE earn_external_position_detections (
    organization_id TEXT NOT NULL,
    environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
    holding_digest TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, environment, holding_digest)
);
ALTER TABLE earn_external_position_detections ENABLE ROW LEVEL SECURITY;
ALTER TABLE earn_external_position_detections FORCE ROW LEVEL SECURITY;
CREATE POLICY sdp_tenant_isolation ON earn_external_position_detections
    USING (sdp_tenant_isolation_allows(organization_id))
    WITH CHECK (sdp_tenant_isolation_allows(organization_id));
ALTER TABLE earn_external_position_detections ADD CONSTRAINT earn_external_detection_org_fk
    FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE NOT VALID;

-- Archived watches include both expired preparations and real exits.
-- Only a positive observation establishes history without a settlement.
-- Existing closed positions are covered by their movement ledger.
ALTER TABLE earn_customer_routes
  ADD COLUMN observed_holding boolean NOT NULL DEFAULT false;


-- One optional opaque identifier across the wallet's strategies and re-entries.
CREATE TABLE earn_customer_references (
  organization_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
  owner_address TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  external_id TEXT NOT NULL CHECK (external_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  PRIMARY KEY (organization_id, project_id, environment, owner_address)
);
ALTER TABLE earn_customer_references ENABLE ROW LEVEL SECURITY;
ALTER TABLE earn_customer_references FORCE ROW LEVEL SECURITY;
CREATE POLICY sdp_tenant_isolation ON earn_customer_references
  USING (sdp_tenant_isolation_allows(organization_id))
  WITH CHECK (sdp_tenant_isolation_allows(organization_id));
ALTER TABLE earn_customer_references ADD CONSTRAINT earn_customer_references_project_fk
  FOREIGN KEY (project_id, organization_id) REFERENCES projects(id, organization_id)
  ON DELETE CASCADE NOT VALID;

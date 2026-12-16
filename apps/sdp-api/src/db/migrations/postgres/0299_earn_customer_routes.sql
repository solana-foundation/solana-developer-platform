-- One dashboard watch per physical holding. The most recent build id
-- fences observations that were already in flight at the next preparation.
CREATE TABLE earn_customer_routes (
  build_id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
  owner_address TEXT NOT NULL,
  strategy_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  vault_address TEXT NOT NULL,
  token_mint TEXT NOT NULL,
  share_mint TEXT NOT NULL,
  last_valid_block_height NUMERIC NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'archived')),
  prepared_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- A new preparation goes to the front of the queue until its first claim.
  next_check_at TIMESTAMPTZ,
  UNIQUE (organization_id, project_id, environment, owner_address,
          provider, vault_address, token_mint, share_mint)
);
CREATE INDEX earn_customer_routes_due
  ON earn_customer_routes (environment, next_check_at NULLS FIRST, prepared_at, build_id)
  WHERE status IN ('pending', 'active');

ALTER TABLE earn_customer_routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE earn_customer_routes FORCE ROW LEVEL SECURITY;
CREATE POLICY sdp_tenant_isolation ON earn_customer_routes
  USING (sdp_tenant_isolation_allows(organization_id))
  WITH CHECK (sdp_tenant_isolation_allows(organization_id));
ALTER TABLE earn_customer_routes ADD CONSTRAINT earn_customer_routes_project_fk
  FOREIGN KEY (project_id, organization_id) REFERENCES projects(id, organization_id)
  ON DELETE CASCADE NOT VALID;

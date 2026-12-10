-- Separate provider-owned executions from historical sign-only requests.
CREATE TABLE custody_async_transactions (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
  custody_wallet_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  movement TEXT NOT NULL,
  binding JSONB NOT NULL CHECK (jsonb_typeof(binding) = 'object'),
  approval_deadline TIMESTAMPTZ NOT NULL,
  unsigned_transaction TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  principal JSONB NOT NULL CHECK (jsonb_typeof(principal) IN ('object', 'null')),
  status TEXT NOT NULL CHECK (status IN ('prepared','submitting','pending','executing','completed','failed','cancelled')),
  provider_transaction_id TEXT,
  provider_status TEXT,
  signature TEXT,
  verification_status TEXT NOT NULL DEFAULT 'unverified' CHECK (verification_status IN ('unverified','verified','failed')),
  verified_transaction TEXT,
  executed_block_height NUMERIC,
  error TEXT,
  last_polled_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, environment, external_id),
  CHECK (verification_status = 'unverified' OR status = 'completed'),
  CHECK ((verification_status = 'verified') = (verified_transaction IS NOT NULL)),
  CHECK ((verified_transaction IS NULL) = (executed_block_height IS NULL)),
  CHECK ((status = 'completed') = (signature IS NOT NULL)),
  CHECK (status NOT IN ('pending','executing','completed') OR provider_transaction_id IS NOT NULL)
);
CREATE INDEX custody_async_transactions_pending_idx ON custody_async_transactions (environment, updated_at, id)
  WHERE status IN ('submitting','pending','executing');
CREATE INDEX custody_async_transactions_signature_idx
  ON custody_async_transactions (organization_id, environment, signature) WHERE signature IS NOT NULL;
ALTER TABLE custody_async_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE custody_async_transactions FORCE ROW LEVEL SECURITY;
CREATE POLICY sdp_tenant_isolation ON custody_async_transactions
  USING (sdp_tenant_isolation_allows(organization_id))
  WITH CHECK (sdp_tenant_isolation_allows(organization_id));
ALTER TABLE custody_async_transactions ADD CONSTRAINT custody_async_transactions_project_fk
  FOREIGN KEY (project_id, organization_id) REFERENCES projects(id, organization_id) NOT VALID;
ALTER TABLE custody_async_transactions ADD CONSTRAINT custody_async_transactions_wallet_fk
  FOREIGN KEY (custody_wallet_id) REFERENCES custody_wallets(id) NOT VALID;

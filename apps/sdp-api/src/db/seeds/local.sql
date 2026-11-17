-- Seed data for local development
-- Run with: pnpm db:seed:local

-- Seeding crosses tenant boundaries; forced row-level security (migration
-- 0063) also binds non-superuser table owners, so declare the privileged
-- session identity explicitly.
SET app.tenant_isolation_identity = 'system';

-- Add some allowlist entries for testing
INSERT INTO allowlist (id, type, value, tier, notes) VALUES
    ('al_001', 'domain', 'solana.org', 'enterprise', 'Solana Foundation'),
    ('al_002', 'domain', 'solana.com', 'enterprise', 'Solana team'),
    ('al_003', 'domain', 'jump.com', 'enterprise', 'Jump Crypto'),
    ('al_004', 'email', 'test@example.com', 'standard', 'Test account');

-- Create a test user
INSERT INTO users (id, email, email_verified, name, status) VALUES
    ('usr_test123456789', 'test@example.com', 1, 'Test User', 'active');

-- Create a test organization
INSERT INTO organizations (id, name, slug, tier, status) VALUES
    ('org_test123456789', 'Test Organization', 'test-org', 'individual', 'active');

-- Link user to organization as admin
INSERT INTO organization_members (id, organization_id, user_id, role, status) VALUES
    ('mem_test123456789', 'org_test123456789', 'usr_test123456789', 'admin', 'active');

-- Create a test project (api_keys.project_id is a required reference)
INSERT INTO projects (id, organization_id, name, slug, environment, status, created_by) VALUES
    ('prj_test123456789', 'org_test123456789', 'Default Sandbox Project', 'default-sandbox', 'sandbox', 'active', 'usr_test123456789');

-- Create a test API key
-- key_hash is derived from the documented dev key under this database's
-- API_KEY_PEPPER (HMAC-SHA-256, pgcrypto), so it matches what auth computes and
-- can never drift from the key. `pnpm db:seed:local` passes the pepper as the
-- psql variable `pepper` and refuses without it: the API has no unpeppered path
-- (HOO-2219). In production, never seed this key.
INSERT INTO api_keys (
    id, organization_id, project_id, created_by, name, key_prefix, key_hash,
    grants, rate_limit_tier, status
) VALUES (
    'key_test123456789',
    'org_test123456789',
    'prj_test123456789',
    'usr_test123456789',
    'Development Key',
    'sk_test_abc',
    encode(hmac('sk_test_abcdefghijklmnopqrstuvwxyz123456', :'pepper', 'sha256'), 'hex'),
    ARRAY(SELECT unnest(ARRAY[
      'transfers.read', 'transfers.execute', 'transfer_batches.read', 'transfer_batches.execute',
      'payment_requests.read', 'payment_requests.manage', 'counterparties.read',
      'counterparties.manage', 'counterparties.execute', 'transactions.read', 'recurring.read',
      'recurring.manage', 'recurring.execute', 'subscriptions.read', 'subscriptions.manage',
      'subscriptions.execute', 'wallets.read', 'wallets.manage', 'wallets.execute',
      'compliance.execute', 'projects.read', 'organizations.read'
    ])),
    'standard',
    'active'
);

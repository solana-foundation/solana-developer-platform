-- Reserve aggregate deposit exposure before an external custodian may execute.
CREATE TABLE earn_async_deposit_reservations (
  execution_id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('sandbox','production')),
  provider TEXT NOT NULL,
  vault_address TEXT NOT NULL,
  amount NUMERIC NOT NULL CHECK (amount > 0),
  status TEXT NOT NULL CHECK (status IN ('active','recorded','released')),
  movement_id TEXT,
  CHECK ((status = 'recorded') = (movement_id IS NOT NULL))
);
CREATE INDEX earn_async_deposit_reservations_exposure_idx
  ON earn_async_deposit_reservations (environment, provider, vault_address) WHERE status = 'active';
ALTER TABLE earn_async_deposit_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE earn_async_deposit_reservations FORCE ROW LEVEL SECURITY;
CREATE POLICY sdp_tenant_isolation ON earn_async_deposit_reservations
  USING (sdp_tenant_isolation_allows(organization_id))
  WITH CHECK (sdp_tenant_isolation_allows(organization_id));
ALTER TABLE earn_async_deposit_reservations ADD CONSTRAINT earn_async_deposit_reservations_execution_fk
  FOREIGN KEY (execution_id) REFERENCES custody_async_transactions(id) NOT VALID;
ALTER TABLE earn_async_deposit_reservations ADD CONSTRAINT earn_async_deposit_reservations_project_fk
  FOREIGN KEY (project_id, organization_id) REFERENCES projects(id, organization_id) NOT VALID;

CREATE OR REPLACE FUNCTION earn_vault_deposit_exposure(
    p_environment TEXT,
    p_provider TEXT,
    p_vault_address TEXT
)
RETURNS NUMERIC
LANGUAGE plpgsql STABLE
AS $$
DECLARE
    v_prior_identity TEXT := COALESCE(current_setting('app.tenant_isolation_identity', true), '');
    v_prior_actor    TEXT := COALESCE(current_setting('app.tenant_isolation_actor', true), '');
    v_total          NUMERIC;
BEGIN
    PERFORM set_config('app.tenant_isolation_identity', 'system', true);
    PERFORM set_config('app.tenant_isolation_actor', 'earn:vault-exposure-cap', true);

    SELECT COALESCE(SUM(COALESCE(amount_settled, amount_requested)::numeric), 0)
      INTO v_total
      FROM earn_movements
     WHERE environment = p_environment
       AND provider = p_provider
       AND vault_address = p_vault_address
       AND execution_model = 'vault_direct'
       AND direction = 'deposit'
       AND status IN ('requested', 'submitted', 'confirmed', 'finalized');

    SELECT v_total + COALESCE(SUM(reservation.amount), 0) INTO v_total
      FROM earn_async_deposit_reservations reservation
      JOIN custody_async_transactions execution ON execution.id = reservation.execution_id
     WHERE reservation.environment = p_environment AND reservation.provider = p_provider
       AND reservation.vault_address = p_vault_address AND reservation.status = 'active'
       AND execution.status NOT IN ('failed','cancelled') AND execution.verification_status <> 'failed';

    PERFORM set_config('app.tenant_isolation_identity', v_prior_identity, true);
    PERFORM set_config('app.tenant_isolation_actor', v_prior_actor, true);

    RETURN v_total;
END
$$;

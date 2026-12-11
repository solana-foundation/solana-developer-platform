-- Added before async execution is enabled. Existing workers read extra columns safely.
ALTER TABLE operation_attempts ADD COLUMN execution_lane TEXT NOT NULL DEFAULT 'sync';
ALTER TABLE operation_attempts ADD CONSTRAINT operation_attempts_execution_lane_check
  CHECK (execution_lane IN ('sync', 'async')) NOT VALID;

-- Recover the prior PR implementation's committed dispatch fence, including a crash
-- before it inserted the custody row. This is a one-time migration of that legacy format.
UPDATE operation_attempts attempt SET execution_lane = 'async', observation_only = TRUE
WHERE EXISTS (SELECT 1 FROM custody_async_transactions execution
  WHERE execution.external_id = attempt.id AND execution.organization_id = attempt.organization_id
    AND execution.project_id = attempt.project_id AND execution.environment = attempt.environment)
 OR (attempt.dispatch_started_at IS NOT NULL AND attempt.proposal_binding IS NULL
   AND attempt.signed_transaction IS NULL AND EXISTS (
     SELECT 1 FROM operations operation JOIN custody_wallets wallet
       ON wallet.id = operation.source ->> 'walletId' AND wallet.organization_id = operation.organization_id
     WHERE operation.id = attempt.operation_id AND wallet.provider = 'fireblocks'));

-- A rollback worker must never bind a sign-only request to provider-owned work.
CREATE FUNCTION protect_async_operation_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.execution_lane = 'async' AND
     (NEW.execution_lane <> 'async' OR NEW.proposal_binding IS NOT NULL OR NOT NEW.observation_only) THEN
    RAISE EXCEPTION 'Async custody attempt permits observation only';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER protect_async_operation_attempt BEFORE UPDATE ON operation_attempts
  FOR EACH ROW EXECUTE FUNCTION protect_async_operation_attempt();

-- Older workers can observe the fence but cannot terminate the operation as an unsent sync tx.
CREATE FUNCTION protect_async_operation_outcome() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IN ('failed', 'cancelled') AND EXISTS (
    SELECT 1 FROM operation_attempts attempt JOIN custody_async_transactions execution
      ON execution.external_id = attempt.id AND execution.organization_id = attempt.organization_id
      AND execution.project_id = attempt.project_id AND execution.environment = attempt.environment
    WHERE attempt.operation_id = OLD.id AND attempt.execution_lane = 'async'
      AND (execution.status IN ('prepared','submitting','pending','executing')
        OR (execution.status = 'completed' AND execution.verification_status IN ('unverified','verified')))
  ) THEN
    RAISE EXCEPTION 'Async custody execution still requires observation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER protect_async_operation_outcome BEFORE UPDATE OF status ON operations
  FOR EACH ROW EXECUTE FUNCTION protect_async_operation_outcome();

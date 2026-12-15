-- A domain can require positive settlement evidence after a verified handoff.
-- Unverified and disputed executions remain open until a definitive resolution.
SET LOCAL lock_timeout = '5s';
ALTER TABLE operation_attempts ADD COLUMN required_completion_ref JSONB;
ALTER TABLE operation_attempts ADD COLUMN completion_ready BOOLEAN NOT NULL DEFAULT FALSE;

-- A current release fences earlier redemption cycles. Only its own finalized
-- receipt can complete the verified action, even under a rollback worker.
CREATE FUNCTION earn_mark_release_completion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE operation_attempts
     SET required_completion_ref = jsonb_build_object('kind','earn.redemption_release','id',NEW.id),
         completion_ready = NEW.release_finalized_at IS NOT NULL
   WHERE id = NEW.consumed_attempt_id AND build_ref ->> 'id' = NEW.id
     AND organization_id = NEW.organization_id AND project_id = NEW.project_id
     AND environment = NEW.environment;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Current redemption release lost its operation attempt';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER earn_mark_release_completion
AFTER INSERT OR UPDATE OF consumed_attempt_id, release_finalized_at
ON earn_wallet_withdrawal_request_transactions
FOR EACH ROW WHEN (NEW.consumed_attempt_id IS NOT NULL AND NEW.action = 'cancel'
  AND NEW.mechanism = 'operator_redemption' AND NEW.withdrawal_request_id IS NULL
  AND NEW.operation_only)
EXECUTE FUNCTION earn_mark_release_completion();

-- Include accepted releases still in flight when the migration runs.
UPDATE operation_attempts attempt
   SET required_completion_ref = jsonb_build_object('kind','earn.redemption_release','id',release.id),
       completion_ready = release.release_finalized_at IS NOT NULL
  FROM earn_wallet_withdrawal_request_transactions release
 WHERE attempt.id = release.consumed_attempt_id AND attempt.build_ref ->> 'id' = release.id
   AND attempt.organization_id = release.organization_id AND attempt.project_id = release.project_id
   AND attempt.environment = release.environment AND release.action = 'cancel'
   AND release.mechanism = 'operator_redemption' AND release.withdrawal_request_id IS NULL
   AND release.operation_only;

CREATE OR REPLACE FUNCTION protect_async_operation_outcome() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IN ('failed', 'cancelled', 'completed') AND EXISTS (
    SELECT 1 FROM operation_attempts attempt
    JOIN custody_async_transactions execution
      ON execution.external_id = attempt.id AND execution.organization_id = attempt.organization_id
      AND execution.project_id = attempt.project_id AND execution.environment = attempt.environment
    WHERE attempt.operation_id = OLD.id AND attempt.execution_lane = 'async'
      AND CASE
        WHEN execution.status IN ('failed', 'cancelled') OR execution.verification_status = 'failed' THEN
          NEW.status = 'completed'
          OR NEW.resource_ref IS DISTINCT FROM jsonb_build_object('kind','custody.async_transaction','id',execution.id)
        WHEN execution.status = 'completed' AND execution.verification_status = 'verified' THEN
          -- Only a matching committed handoff can delegate outcomes to the domain.
          attempt.resource_ref IS NULL OR attempt.resource_ref IS DISTINCT FROM OLD.resource_ref
          OR NEW.resource_ref IS DISTINCT FROM OLD.resource_ref
          OR COALESCE(attempt.resource_ref ->> 'kind' LIKE 'custody.%', TRUE)
          OR (attempt.required_completion_ref IS NOT NULL AND (
            NEW.status <> 'completed' OR NOT attempt.completion_ready
            OR OLD.resource_ref IS DISTINCT FROM attempt.required_completion_ref
          ))
        ELSE TRUE
      END
  ) THEN
    RAISE EXCEPTION 'Async custody execution still requires observation';
  END IF;
  RETURN NEW;
END $$;

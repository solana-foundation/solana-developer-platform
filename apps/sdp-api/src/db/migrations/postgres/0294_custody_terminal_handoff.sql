-- Older workers can treat an async attempt as an expired sync build. Until
-- handoff only the custody transition can finish it and release its holds.
-- Keep disputed current releases nonterminal: the previous revision fences
-- historical requests using the operation's status.
CREATE OR REPLACE FUNCTION protect_async_operation_outcome() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IN ('failed', 'cancelled', 'completed') AND EXISTS (
    SELECT 1 FROM operation_attempts attempt
    JOIN custody_async_transactions execution
      ON execution.external_id = attempt.id AND execution.organization_id = attempt.organization_id
      AND execution.project_id = attempt.project_id AND execution.environment = attempt.environment
    LEFT JOIN earn_wallet_withdrawal_request_transactions release
      ON release.consumed_attempt_id = attempt.id AND release.id = attempt.build_ref ->> 'id'
      AND release.organization_id = attempt.organization_id AND release.project_id = attempt.project_id
      AND release.environment = attempt.environment AND release.action = 'cancel'
      AND release.mechanism = 'operator_redemption' AND release.withdrawal_request_id IS NULL
      AND release.operation_only
    WHERE attempt.operation_id = OLD.id AND attempt.execution_lane = 'async'
      AND CASE
        WHEN execution.status IN ('failed', 'cancelled') OR execution.verification_status IN ('failed','refused') THEN
          NEW.status = 'completed'
          OR NEW.resource_ref IS DISTINCT FROM jsonb_build_object('kind','custody.async_transaction','id',execution.id)
          OR (release.id IS NOT NULL AND execution.verification_status = 'refused')
        WHEN execution.status = 'completed' AND execution.verification_status = 'verified' THEN
          -- Only a matching committed handoff can delegate outcomes to the domain.
          attempt.resource_ref IS NULL OR attempt.resource_ref IS DISTINCT FROM OLD.resource_ref
          OR NEW.resource_ref IS DISTINCT FROM OLD.resource_ref
          OR COALESCE(attempt.resource_ref ->> 'kind' LIKE 'custody.%', TRUE)
          OR (release.id IS NOT NULL AND (
            NEW.status <> 'completed' OR release.release_finalized_at IS NULL
            OR OLD.resource_ref IS DISTINCT FROM jsonb_build_object('kind','earn.redemption_release','id',release.id)
          ))
        ELSE TRUE
      END
  ) THEN
    RAISE EXCEPTION 'Async custody execution still requires observation';
  END IF;
  RETURN NEW;
END $$;

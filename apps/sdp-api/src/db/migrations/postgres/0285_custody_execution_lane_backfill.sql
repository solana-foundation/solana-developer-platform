-- Separate from DDL so the attempt scan does not retain an exclusive table lock.
-- Recover the prior PR implementation's committed dispatch fence, including a crash
-- before it inserted the custody row. This is a one-time migration of that legacy format.
UPDATE operation_attempts attempt SET execution_lane = 'async'
WHERE EXISTS (SELECT 1 FROM custody_async_transactions execution
  WHERE execution.external_id = attempt.id AND execution.organization_id = attempt.organization_id
    AND execution.project_id = attempt.project_id AND execution.environment = attempt.environment)
 OR (attempt.dispatch_started_at IS NOT NULL AND attempt.proposal_binding IS NULL
   AND attempt.signed_transaction IS NULL AND EXISTS (
     SELECT 1 FROM operations operation JOIN custody_wallets wallet
       ON wallet.id = operation.source ->> 'walletId' AND wallet.organization_id = operation.organization_id
     WHERE operation.id = attempt.operation_id AND wallet.provider = 'fireblocks'));

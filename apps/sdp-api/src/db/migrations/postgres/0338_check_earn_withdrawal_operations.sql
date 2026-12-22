-- Migration 0241 kept queued exits. Before replacing recovery by position,
-- verify each open request in a project has an operation to cancel. Run with
-- the migration role. Do not invent a principal or infer a link by position.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM earn_vault_withdrawal_requests request
        JOIN earn_vault_withdrawal_request_statuses state ON state.id = request.status
        WHERE NOT state.is_terminal AND request.project_id IS NOT NULL
          AND NOT EXISTS (
              SELECT 1 FROM operations op
              WHERE op.organization_id = request.organization_id
                AND op.project_id = request.project_id
                AND op.environment = request.environment
                AND op.kind = 'earn.withdraw'
                AND CASE WHEN request.custody_wallet_id IS NULL
                    THEN op.source ->> 'ownerAddress' = request.owner_address
                    ELSE op.source ->> 'walletId' = request.custody_wallet_id END
                AND (
                    (op.resource_ref ->> 'kind' = 'earn.withdrawal_request'
                        AND op.resource_ref ->> 'id' = request.id)
                    -- A worker writes the signed request before linking its
                    -- resource. The request key is the accepted attempt id.
                    OR (op.resource_ref IS NULL AND EXISTS (
                        SELECT 1 FROM operation_attempts attempt
                        WHERE attempt.id = request.client_request_id
                          AND attempt.operation_id = op.id
                          AND attempt.organization_id = op.organization_id
                          AND attempt.project_id = op.project_id
                          AND attempt.environment = op.environment
                          AND attempt.action_id = op.action_id
                          AND attempt.action_version = op.action_version
                          AND attempt.execution_requested_at IS NOT NULL
                          AND attempt.signature = request.creation_signature
                    ))
                )
          )
    ) THEN
        RAISE EXCEPTION 'Open Earn withdrawal lacks an operation. Resolve it on the previous API or backfill its verified operation before retrying.';
    END IF;
END;
$$;

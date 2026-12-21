import type { DatabaseExecutor } from "@/db/client";
import type { OperationScope } from "./operations.repository";

/** Only wallets with observed holdings or settled owner deposits can be labelled. */
export async function hasEarnCustomer(
  db: DatabaseExecutor,
  scope: OperationScope,
  address: string
) {
  const tenant = [scope.organizationId, scope.projectId, scope.environment, address];
  return Boolean(
    await db.queryOne(
      `SELECT 1 FROM earn_customer_routes
      WHERE organization_id=? AND project_id=? AND environment=? AND owner_address=?
        AND (observed_holding OR status='active')
    UNION ALL
    SELECT 1 FROM earn_positions p JOIN earn_movements m
      ON m.position_id=p.id AND m.organization_id=p.organization_id AND m.project_id=p.project_id
      AND m.environment=p.environment AND m.owner_address=p.owner_address
      WHERE p.organization_id=? AND p.project_id=? AND p.environment=? AND p.owner_address=?
        AND p.kind='vault_direct' AND p.custody_wallet_id IS NULL AND m.custody_wallet_id IS NULL
        AND m.direction='deposit' AND m.status='finalized' LIMIT 1`,
      [...tenant, ...tenant]
    )
  );
}

/** The same primary key serializes dashboard and deposit claims, including archived IDs. */
export async function claimCustomerReference(
  db: DatabaseExecutor,
  scope: OperationScope,
  input: { ownerAddress: string; reference: string }
) {
  return db.queryOne(
    `INSERT INTO earn_customer_references
      (organization_id, project_id, environment, owner_address, external_id)
      VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING owner_address`,
    [scope.organizationId, scope.projectId, scope.environment, input.ownerAddress, input.reference]
  );
}

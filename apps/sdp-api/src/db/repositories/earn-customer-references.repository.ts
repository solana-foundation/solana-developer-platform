import type { DatabaseExecutor } from "@/db/client";
import { CUSTOMER_HISTORY_POSITION_SQL } from "./earn-customer-routes.repository";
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
    SELECT 1 FROM earn_positions
      WHERE organization_id=? AND project_id=? AND environment=? AND owner_address=?
        AND ${CUSTOMER_HISTORY_POSITION_SQL} LIMIT 1`,
      [...tenant, ...tenant]
    )
  );
}

/** The insert in the operation transaction still decides concurrent claims. */
export async function conflictsWithCustomerReference(
  db: DatabaseExecutor,
  scope: OperationScope,
  address: string,
  reference: string
) {
  return Boolean(
    await db.queryOne(
      `SELECT 1 FROM earn_customer_references
       WHERE organization_id = ? AND project_id = ? AND environment = ? AND owner_address = ?
         AND (status <> 'active' OR external_id <> ?)`,
      [scope.organizationId, scope.projectId, scope.environment, address, reference]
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

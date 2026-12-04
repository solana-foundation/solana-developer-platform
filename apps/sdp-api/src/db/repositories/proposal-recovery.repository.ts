import { DatabaseError } from "pg";
import type { DatabaseExecutor } from "@/db/client";
import {
  describeMoneyPrincipal,
  type MoneyPrincipal,
  moneyPrincipalSchema,
} from "@/lib/money-principal";
import { getLogger } from "@/runtime/logger";

/** Give a live sender time to claim before recovery observes an unsent payment. */
export const CUSTODY_PROPOSAL_DISCOVERY_GRACE_MS = 2 * 60 * 1000;

/** Flag exactly the affected principal while its authority change commits. */
export async function requestPendingProposalRecovery(
  db: DatabaseExecutor,
  input: {
    organizationId: string;
    projectId?: string;
    principal: MoneyPrincipal;
    now: string;
  }
): Promise<void> {
  const principal = moneyPrincipalSchema.parse(input.principal);
  const projectClause = input.projectId === undefined ? "" : " AND cp.project_id = ?";
  await db.execute(
    `UPDATE custody_proposals cp
        SET recheck_requested_at = ?
       FROM payment_transfers pt
      WHERE pt.id = cp.payment_transfer_id AND cp.organization_id = ?${projectClause}
        AND cp.status = 'active' AND pt.status = 'processing'
        AND pt.initiated_by_principal = ?::jsonb`,
    [
      input.now,
      input.organizationId,
      ...(input.projectId === undefined ? [] : [input.projectId]),
      JSON.stringify(principal),
    ]
  );
}

/**
 * Expedite recovery after withdrawing authority, without making withdrawal
 * depend on the wake. The caller must hold an open transaction and complete
 * its authority writes first. The minute sweep remains the fallback.
 * Savepoint failures propagate because the outer transaction is then unsafe.
 */
export async function wakePendingProposalRecoveryBestEffort(
  tx: DatabaseExecutor,
  input: Parameters<typeof requestPendingProposalRecovery>[1]
): Promise<void> {
  await tx.execute("SAVEPOINT custody_proposal_recovery_wake");
  try {
    await requestPendingProposalRecovery(tx, input);
  } catch (error) {
    await tx.execute("ROLLBACK TO SAVEPOINT custody_proposal_recovery_wake");
    await tx.execute("RELEASE SAVEPOINT custody_proposal_recovery_wake");
    // A PostgreSQL CHECK failure can include the full row in its DETAIL.
    // Never log that error or its message.
    getLogger().error(
      {
        event: "proposal_recovery_wake_failed",
        organizationId: input.organizationId,
        projectId: input.projectId,
        principal: describeMoneyPrincipal(input.principal),
        sqlstate: error instanceof DatabaseError ? error.code : undefined,
      },
      "Proposal recovery wake failed; the minute sweep will retry"
    );
    return;
  }
  await tx.execute("RELEASE SAVEPOINT custody_proposal_recovery_wake");
}

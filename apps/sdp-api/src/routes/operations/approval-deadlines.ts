import {
  OPERATION_FEATURES,
  OPERATION_FEATURES_HEADER,
  type Operation,
  operationFeatures,
} from "@sdp/types/operations";
import { z } from "zod";
import { getDb } from "@/db/client";
import type { OperationScope } from "@/db/repositories/operations.repository";
import { getOptionalAuth } from "@/lib/auth";
import type { AppContext } from "@/routes/earn/context";
import { custodyApprovalInstructions } from "@/services/custody/signing/approval-instructions";

/** API keys get pending deadlines by default. Dashboard readers still negotiate the field. */
export async function approvalDeadlines(
  c: AppContext,
  scope: OperationScope,
  operations: Operation[]
): Promise<Operation[]> {
  c.header("Vary", OPERATION_FEATURES_HEADER, { append: true });
  const features = operationFeatures(c.req.header(OPERATION_FEATURES_HEADER));
  if (
    getOptionalAuth(c)?.authType !== "api_key" &&
    !features.includes(OPERATION_FEATURES.custodyDeadline)
  )
    return operations;
  const ids = operations
    .filter((operation) => operation.nextAction?.type === "sign_in_provider")
    .map((operation) => operation.id);
  if (ids.length === 0) return operations;
  const rows = await getDb(c.env).queryMany(
    `SELECT attempt.operation_id, execution.approval_deadline FROM operation_attempts attempt
      JOIN custody_async_transactions execution ON execution.external_id = attempt.id
        AND execution.organization_id = attempt.organization_id AND execution.project_id = attempt.project_id
        AND execution.environment = attempt.environment
      JOIN operations operation ON operation.id = attempt.operation_id AND operation.action_id = attempt.action_id
        AND operation.action_version = attempt.action_version
      WHERE attempt.organization_id = ? AND attempt.project_id = ? AND attempt.environment = ?
        AND attempt.operation_id = ANY(?::text[])`,
    [scope.organizationId, scope.projectId, scope.environment, ids]
  );
  const deadlines = new Map(
    z
      .array(z.object({ operation_id: z.string(), approval_deadline: z.coerce.date() }))
      .parse(rows)
      .map((row) => [row.operation_id, row.approval_deadline.toISOString()])
  );
  return operations.map((operation) => {
    const expiresAt = deadlines.get(operation.id);
    if (operation.nextAction?.type !== "sign_in_provider" || expiresAt === undefined)
      return operation;
    return {
      ...operation,
      nextAction: {
        ...operation.nextAction,
        instructions: custodyApprovalInstructions(null),
        expiresAt,
      },
    };
  });
}

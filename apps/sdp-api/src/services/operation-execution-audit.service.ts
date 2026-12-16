import { type DatabaseClient, getDb } from "@/db/client";
import {
  createOperationsRepository,
  type OperationClaim,
  type OperationScope,
  type OperationSignedAttempt,
} from "@/db/repositories/operations.repository";
import { type MoneyPrincipal, moneyPrincipalSchema } from "@/lib/money-principal";
import type { AppContext } from "@/routes/earn/context";
import { getLogger } from "@/runtime/logger";
import type { Env } from "@/types/env";
import {
  type AuditIntent,
  type AuditLogEntry,
  AuditService,
  createSystemAuditService,
  criticalIntentRecord,
  criticalOutcomeEntry,
} from "./audit.service";

interface AcceptedAttempt extends OperationScope {
  operationId: string;
  kind: OperationClaim["operation"]["kind"];
  actionId: string;
  version: number;
  attemptId: string;
  principal: MoneyPrincipal;
}

function acceptanceEntry(attempt: AcceptedAttempt): AuditLogEntry {
  const { organizationId, operationId, principal, ...metadata } = attempt;
  return {
    organizationId,
    userId: principal.kind === "member" ? principal.userId : undefined,
    apiKeyId: principal.kind === "api_key" ? principal.apiKeyId : undefined,
    action: "submit",
    resourceType: "earn_operation",
    resourceId: operationId,
    metadata,
  };
}

/** Mark the attempt and seal its outcome under the same audit writer lock. */
async function acceptanceOutcome(
  tx: DatabaseClient,
  intent: AuditIntent,
  attemptId: string,
  metadata: Record<string, unknown>
) {
  const updated = await tx.queryOne(
    `UPDATE operation_attempts SET acceptance_audited_at = now(), acceptance_audit_retry_at = NULL
     WHERE id = ? AND organization_id = ? AND operation_id = ? AND audit_intent_id = ?
       AND acceptance_audited_at IS NULL RETURNING id`,
    [attemptId, intent.entry.organizationId, intent.entry.resourceId, intent.id]
  );
  if (updated === null) return { entry: null, result: undefined };
  // Older revisions may already have sealed the outcome before this marker existed.
  const found = await tx.queryOne(
    `SELECT 1 FROM audit_logs WHERE organization_id = ? AND action = 'submit'
       AND resource_type = 'earn_operation' AND resource_id = ?
       AND CASE WHEN metadata IS NOT NULL AND pg_input_is_valid(metadata, 'jsonb')
         THEN metadata::jsonb ->> 'auditIntentId' = ? AND metadata::jsonb ->> 'auditPhase' = 'outcome'
           AND metadata::jsonb ->> 'executionStage' = 'accepted' ELSE false END LIMIT 1`,
    [intent.entry.organizationId, intent.entry.resourceId, intent.id]
  );
  const entry =
    found === null
      ? criticalOutcomeEntry(intent, {
          metadata: {
            executionStage: "accepted",
            sideEffectsPerformedByRequest: false,
            settlementObserved: false,
            ...metadata,
          },
        })
      : null;
  return { entry, result: undefined };
}

/**
 * Deposit admission is fail closed and atomic with queue acceptance. Exits keep
 * their durable queue request when auditing is unavailable (ADR 0002), matching
 * movement-audit.ts. The operation attempt remains authoritative in either case.
 */
export async function acceptOperationExecution(
  c: AppContext,
  scope: OperationScope,
  claim: OperationClaim,
  signed?: OperationSignedAttempt
): Promise<void> {
  const repository = createOperationsRepository(getDb(c.env));
  const exit = claim.operation.kind === "earn.withdraw";
  if (exit) await repository.requestExecution(scope, claim, signed);
  const entry = acceptanceEntry({
    ...scope,
    operationId: claim.operation.id,
    kind: claim.operation.kind,
    actionId: claim.operation.actionId,
    version: claim.operation.version,
    attemptId: claim.attempt.id,
    principal: claim.attempt.principal,
  });
  const audit = new AuditService(getDb(c.env));
  let linked: AuditIntent | null;
  try {
    linked = await audit.beginCriticalWithin(c, entry, (tx, id) =>
      repository.requestExecutionWithin(tx, scope, claim, id, signed)
    );
  } catch (error) {
    if (!exit) throw error;
    logAuditFailure(scope, claim, error);
    return;
  }
  // Acceptance is durable now. An outcome read/write outage cannot turn the
  // accepted request into an apparent execution refusal.
  try {
    const auditIntentId =
      linked?.id ?? (await repository.getAttempt(scope, claim.operation.id))?.auditIntentId;
    if (auditIntentId !== null && auditIntentId !== undefined)
      await audit.logWithin(c, (tx) =>
        acceptanceOutcome(tx, { id: auditIntentId, entry }, claim.attempt.id, {
          operationStatus: claim.recoveryRequired ? claim.operation.status : "queued",
        })
      );
  } catch (error) {
    logAuditFailure(scope, claim, error);
  }
}

function logAuditFailure(scope: OperationScope, claim: OperationClaim, error: unknown) {
  getLogger().error(
    {
      event: "operation_acceptance_audit_failed",
      operationId: claim.operation.id,
      actionId: claim.operation.actionId,
      organizationId: scope.organizationId,
      error,
    },
    "Execution remains queued; its accepted-action audit needs reconciliation"
  );
}

/** Repair acceptance from the original durable attempt, including archived attempts. */
export async function repairEarnAcceptanceAudits(
  env: Env,
  environment: OperationScope["environment"],
  now = Date.now()
) {
  const attempts = await getDb(env).queryMany<
    AcceptedAttempt & {
      auditIntentId: string | null;
      acceptedAt: string;
    }
  >(
    `SELECT a.organization_id AS "organizationId", a.project_id AS "projectId", a.environment,
       a.id AS "attemptId", a.operation_id AS "operationId", o.kind, a.principal,
       a.action_id AS "actionId", a.action_version AS version, a.audit_intent_id AS "auditIntentId",
       a.execution_requested_at AS "acceptedAt"
     FROM operation_attempts a JOIN operations o ON o.id = a.operation_id
       AND o.organization_id = a.organization_id AND o.project_id = a.project_id
       AND o.environment = a.environment
     WHERE a.environment = ? AND a.execution_requested_at IS NOT NULL
       AND a.acceptance_audited_at IS NULL
       AND (a.acceptance_audit_retry_at IS NULL OR a.acceptance_audit_retry_at <= now())
       AND sdp_try_parse_timestamp(a.execution_requested_at) < ?::timestamptz
     ORDER BY sdp_try_parse_timestamp(a.execution_requested_at), a.id LIMIT 32`,
    [environment, new Date(now - 60_000).toISOString()]
  );
  const audit = createSystemAuditService(env);
  for (const { auditIntentId, acceptedAt, ...attempt } of attempts) {
    try {
      const entry = acceptanceEntry({
        ...attempt,
        principal: moneyPrincipalSchema.parse(attempt.principal),
      });
      entry.metadata = { ...entry.metadata, acceptedAt, backfilled: true };
      let id = auditIntentId;
      if (id === null) {
        if (attempt.kind !== "earn.withdraw")
          throw new Error("Accepted deposit is missing its audit intent");
        const newId = `aint_${crypto.randomUUID()}`;
        const linked = await audit.logSystemWithin(async (tx) => {
          const updated = await tx.queryOne(
            `UPDATE operation_attempts SET audit_intent_id = ? WHERE id = ? AND audit_intent_id IS NULL
               AND execution_requested_at IS NOT NULL RETURNING id`,
            [newId, attempt.attemptId]
          );
          return {
            entry:
              updated === null
                ? null
                : {
                    ...criticalIntentRecord(entry, newId),
                    userId: entry.userId,
                    apiKeyId: entry.apiKeyId,
                  },
            result: updated !== null,
          };
        });
        if (!linked) continue;
        id = newId;
      }
      const intent = { id, entry };
      await audit.logSystemWithin((tx) => acceptanceOutcome(tx, intent, attempt.attemptId, {}));
    } catch (error) {
      getLogger().error(
        {
          event: "operation_acceptance_audit_failed",
          environment,
          operationId: attempt.operationId,
          attemptId: attempt.attemptId,
          organizationId: attempt.organizationId,
          error,
        },
        "Accepted operation still needs audit repair"
      );
      await getDb(env).execute(
        `UPDATE operation_attempts SET acceptance_audit_retry_at = now() + interval '5 minutes'
           WHERE id = ? AND acceptance_audited_at IS NULL`,
        [attempt.attemptId]
      );
    }
  }
}

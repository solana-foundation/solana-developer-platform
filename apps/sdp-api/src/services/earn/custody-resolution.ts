import { currentClusterScope } from "@sdp/rpc/scope";
import { SDP_ENVIRONMENTS } from "@sdp/types/api-keys";
import { MOVEMENTS } from "@sdp/types/movements";
import { preparedWithdrawalOption } from "@sdp/types/operations";
import { z } from "zod";
import { getDb } from "@/db/client";
import { currentDatabaseIdentity } from "@/db/identity";
import {
  type CustodyAsyncTransactionRow,
  CustodyAsyncTransactionsRepository,
} from "@/db/repositories/custody-async-transactions.repository";
import { createOperationsRepository } from "@/db/repositories/operations.repository";
import { conflict, internalError } from "@/lib/errors";
import { createSystemAuditService } from "@/services/audit.service";
import { needsDispatchReview } from "@/services/custody/signing/async-transaction-execution";
import { inspectFinalizedCustodyExecution } from "@/services/custody/signing/async-transaction-receipt";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import type { Env } from "@/types/env";
import { finishAsyncEarnExecution } from "./async-custody";

const identifier = z.string().trim().min(1).max(128);
const review = {
  organizationId: identifier,
  projectId: identifier,
  environment: z.enum(SDP_ENVIRONMENTS),
  operationId: identifier,
  attemptId: identifier,
  executionId: identifier,
  operator: identifier,
  ticket: identifier,
  reason: z.string().trim().min(1).max(500),
  evidence: z.url().startsWith("https://").max(2000),
};
const receiptReview = {
  ...review,
  signature: identifier,
  feeLamports: z.string().regex(/^\d+$/),
};

/** A separate attestation for each decision. No branch permits replacement or broadcast. */
export const custodyResolutionSchema = z.discriminatedUnion("attestation", [
  z.strictObject({ ...review, attestation: z.literal("confirmed_never_sent") }),
  z.strictObject({ ...receiptReview, attestation: z.literal("confirmed_no_earn_effect") }),
  z.strictObject({
    ...receiptReview,
    attestation: z.literal("confirmed_landed_effect"),
    acknowledgedFeePayer: identifier.optional(),
    acknowledgedLifetime: z.literal("blockhash").optional(),
  }),
]);

type Resolution = z.infer<typeof custodyResolutionSchema>;

async function confirmMissingDispatch(env: Env, row: CustodyAsyncTransactionRow) {
  if (!needsDispatchReview(row) || row.provider_transaction_id !== null || row.signature !== null)
    throw conflict("Only an unacknowledged dispatch past its deadline and grace can be retired");
  const movement = row.movement;
  switch (movement) {
    case "earn.deposit":
    case "earn.withdraw":
    case "earn.queued_withdraw_request":
    case "earn.queued_withdraw_cancel":
      break;
    default:
      throw conflict("Not an Earn custody execution");
  }
  const handle = await new CustodyRuntimeTargets(getDb(env), env).asyncTransactionHandle<"earn">(
    {
      organizationId: row.organization_id,
      projectId: row.project_id,
      custodyWalletId: row.custody_wallet_id,
    },
    movement
  );
  if (
    handle === null ||
    handle.provider !== row.binding.provider ||
    (await handle.read(row.binding, row.id, {
      providerId: row.provider_transaction_id,
      unsignedTransaction: row.unsigned_transaction,
    })) !== null
  )
    throw conflict("Dispatch is no longer missing or its bound provider is unavailable");
}

/** All external reads precede the locked, version-checked write. A missing lookup alone
 * never authorizes retirement. The operator must independently establish nonexecution. */
async function reviewEvidence(env: Env, input: Resolution, row: CustodyAsyncTransactionRow) {
  if (input.attestation === "confirmed_never_sent") {
    await confirmMissingDispatch(env, row);
    return { kind: "unsent" as const };
  }
  if (row.verification_status !== "refused" || row.signature !== input.signature)
    throw conflict("Review requires the exact disputed receipt");
  const fresh = await inspectFinalizedCustodyExecution(row);
  if (fresh.kind === "unreadable") throw conflict("Cannot resolve an unreadable custody execution");
  if (fresh.kind === "failed" || fresh.feeLamports !== input.feeLamports)
    throw conflict("Finalized transaction or fee differs from the operator evidence");
  if (input.attestation === "confirmed_no_earn_effect") {
    if (fresh.kind !== "instruction_mismatch" || fresh.hasRequestedInstruction)
      throw conflict("Cannot retire an execution containing approved instructions");
    return { kind: "no_effect" as const };
  }
  if (fresh.kind === "instruction_mismatch")
    throw conflict("Cannot account for changed transaction instructions or authority");
  const differences = fresh.kind === "envelope_mismatch" ? fresh : null;
  if (
    (input.acknowledgedFeePayer ?? null) !== (differences?.feePayer ?? null) ||
    (input.acknowledgedLifetime ?? null) !== (differences?.lifetime ?? null)
  )
    throw conflict("Acknowledge exactly the finalized fee payer and lifetime differences");
  const { blockHeight, context } = await fresh.finalizedContext(
    row.movement === "earn.queued_withdraw_cancel" ? "events" : "receipt"
  );
  if (row.movement === "earn.queued_withdraw_request" && context.blockTime === null)
    throw conflict("Withdrawal requires the finalized creation time");
  return { kind: "landed" as const, receipt: { wire: fresh.wire, blockHeight, context } };
}

/** Operator-only resolution. The command has no signing, dispatch or broadcast path.
 * Confirmed effects return to the existing observation-only operation worker.
 */
export async function resolveEarnCustodyExecution(env: Env, rawInput: Resolution) {
  const input = custodyResolutionSchema.parse(rawInput);
  const identity = currentDatabaseIdentity();
  if (identity?.kind !== "system" || identity.component !== "script:resolve-earn-custody")
    throw internalError("Custody resolution requires the operator command");
  const { organizationId, projectId, environment, operationId, attemptId, executionId } = input;
  const scope = { organizationId, projectId, environment };
  const cluster = currentClusterScope();
  if (
    cluster.environment !== environment ||
    (cluster.projectId !== null && cluster.projectId !== projectId)
  )
    throw conflict("Custody resolution cluster changed");
  const db = getDb(env);
  const row = await new CustodyAsyncTransactionsRepository(db, scope).get(attemptId);
  if (row === null || row.id !== executionId || MOVEMENTS[row.movement].module !== "earn")
    throw conflict("Custody execution does not match the review");
  const decision = await reviewEvidence(env, input, row);
  return createSystemAuditService(env).logSystemWithin(async (tx) => {
    const operations = createOperationsRepository(tx);
    const claim = await operations.claimCustodyResolution(
      scope,
      operationId,
      attemptId,
      executionId,
      row.custody_wallet_id
    );
    const repository = new CustodyAsyncTransactionsRepository(tx, scope);
    const applyDecision = async () => {
      switch (decision.kind) {
        case "landed": {
          const { context } = decision.receipt;
          if (
            preparedWithdrawalOption(claim.operation)?.id === "release_current_redemption" &&
            (context.blockTime === null || !context.logs?.length)
          )
            throw conflict("Redemption release requires finalized time and events");
          await repository.resolveDispute(row, decision.receipt);
          return operations.transition(scope, claim, {
            status: claim.operation.status === "prepared" ? "submitted" : "settling",
            resourceRef: null,
            error: null,
            nextAction: { type: "wait", reason: "Reconciling verified custody execution" },
          });
        }
        case "unsent":
          if (!(await repository.refused(row, "not_sent")))
            throw conflict("Dispatch changed during review");
          break;
        case "no_effect":
          await repository.resolveDispute(row, null);
          break;
        default: {
          const exhaustive: never = decision;
          throw internalError(`Unknown custody review decision: ${exhaustive}`);
        }
      }
      return operations.transition(
        scope,
        claim,
        {
          status: "failed",
          resourceRef: { kind: "custody.async_transaction", id: executionId },
          nextAction: null,
          error:
            decision.kind === "unsent"
              ? {
                  code: "CUSTODY_NOT_SENT",
                  message: "The transaction was not sent to the custody provider",
                }
              : {
                  code: "CUSTODY_EXECUTION_REFUSED",
                  message: "Review confirmed no effect on the Earn position",
                },
        },
        (within) => finishAsyncEarnExecution(within, scope, claim, row)
      );
    };
    const operation = await applyDecision();
    if (!(await operations.release(scope, claim))) throw conflict("Lost custody resolution claim");
    return {
      entry: {
        action: "maintenance" as const,
        resourceType: "earn_operation" as const,
        resourceId: operationId,
        organizationId,
        status: "success" as const,
        metadata: {
          ...input,
          operation: "resolve_earn_custody",
          provider: row.binding.provider,
          providerTransactionId: row.provider_transaction_id,
          previousStatus: row.status,
          previousVerification: row.verification_status,
          previousError: row.error,
          version: row.version,
          decision: decision.kind,
          outcome: operation.status,
        },
      },
      result: { operationId, executionId, status: operation.status },
    };
  });
}

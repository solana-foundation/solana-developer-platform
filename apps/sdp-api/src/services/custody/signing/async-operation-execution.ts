import type { Operation } from "@sdp/types/operations";
import { isStoredDeadlineReached } from "@sdp/types/timestamps";
import {
  type AddressesByLookupTableAddress,
  getBase64Encoder,
  getTransactionDecoder,
} from "@solana/kit";
import { z } from "zod";
import { type DatabaseExecutor, getDb } from "@/db/client";
import {
  type CustodyAsyncTransactionRow,
  CustodyAsyncTransactionsRepository,
} from "@/db/repositories/custody-async-transactions.repository";
import type { OperationClaim, OperationScope } from "@/db/repositories/operations.repository";
import { conflict, custodyPolicyRefusalMessage } from "@/lib/errors";
import { getLogger } from "@/runtime/logger";
import { createOperationsService } from "@/services/operations.service";
import type { Env } from "@/types/env";
import { custodyApprovalInstructions } from "./approval-instructions";
import {
  advanceAsyncCustodyTransaction,
  type CustodyAsyncTransactionHandle,
  needsDispatchReview,
} from "./async-transaction-execution";
import { resolveRequestedLookupTables } from "./async-transaction-receipt";

/** Whether an async execution may start now, and the operation error to show when it may not. */
export const asyncAdmissionSchema = z.discriminatedUnion("allowed", [
  z.object({ allowed: z.literal(true) }),
  z.object({
    allowed: z.literal(false),
    error: z.strictObject({ code: z.string(), message: z.string() }).nullable(),
  }),
]);

export type AsyncAdmission = z.infer<typeof asyncAdmissionSchema>;
export type AsyncAdmissionCheck = (phase: "create" | "observe") => Promise<AsyncAdmission>;

const APPROVAL_EXPIRED = {
  code: "CUSTODY_APPROVAL_EXPIRED",
  message: "The approval window for this custody request has closed",
};

function custodyFailure(row: CustodyAsyncTransactionRow): NonNullable<Operation["error"]> {
  switch (row.error) {
    case "approval_expired":
      return APPROVAL_EXPIRED;
    case "not_sent":
      return {
        code: "CUSTODY_NOT_SENT",
        message: "The transaction was not sent to the custody provider",
      };
    case "policy":
      return {
        code: "CUSTODY_POLICY_REFUSED",
        message: custodyPolicyRefusalMessage(row.binding.provider),
      };
    default:
      return { code: "SIGNING_REJECTED", message: "The custody provider refused this transaction" };
  }
}

function pendingAction(
  row: CustodyAsyncTransactionRow,
  canApprove: boolean
): NonNullable<Operation["nextAction"]> {
  if (needsDispatchReview(row))
    return {
      type: "wait",
      reason:
        "The custody provider has not confirmed the request. Contact support and keep tracking this operation.",
    };
  if (!canApprove || row.status !== "pending" || row.provider_transaction_id === null)
    return { type: "wait", reason: "Waiting for custody provider execution" };
  return {
    type: "sign_in_provider",
    provider: row.binding.provider,
    providerTransactionId: row.provider_transaction_id,
    handoffUrl:
      row.binding.provider === "privy" ? "https://dashboard.privy.io/apps?page=approvals" : null,
    // GET decorates this action for clients that negotiate custody-deadline support.
    // Persisted JSON remains readable by the previous strict reader.
    instructions: custodyApprovalInstructions(row.approval_deadline),
  };
}

/** Shared request driver. Modules supply their reservation, accounting and refusal rules. */
export async function advanceAsyncOperation(input: {
  env: Env;
  scope: OperationScope;
  claim: OperationClaim;
  handle: CustodyAsyncTransactionHandle;
  unsignedTransaction: string;
  approvalDeadline: () => Date;
  admit: AsyncAdmissionCheck;
  recordedRefusal: Operation["error"];
  reserve: (transaction: DatabaseExecutor, executionId: string) => Promise<void>;
  finish: (transaction: DatabaseExecutor, row: CustodyAsyncTransactionRow) => Promise<void>;
  settle: (row: CustodyAsyncTransactionRow, refusal: Operation["error"]) => Promise<Operation>;
  refuse: (cause: unknown) => Operation["error"];
}): Promise<Operation> {
  const { env, scope, claim, handle } = input;
  const service = createOperationsService(env);
  const update = (change: Parameters<typeof service.transition>[2]) =>
    service.transition(scope, claim, change);
  const end = (row: CustodyAsyncTransactionRow, change: Parameters<typeof service.transition>[2]) =>
    service.transition(scope, claim, change, (tx) => input.finish(tx, row));
  const repository = new CustodyAsyncTransactionsRepository(getDb(env), scope);
  const existing = await repository.get(claim.attempt.id);
  // The lane and ledger row commit together. A missing record cannot authorize a new
  // external identity, even if the original provider request is no longer visible.
  if (existing === null && claim.attempt.executionLane === "async")
    throw conflict("The original async custody execution is missing");
  const approvalDeadline = existing?.approval_deadline ?? input.approvalDeadline();
  const expired = () => isStoredDeadlineReached(approvalDeadline, Date.now());
  const admission = await operationAdmission(
    existing,
    expired() || claim.operation.cancelRequestedAt !== null,
    input.recordedRefusal,
    input.admit
  );
  const refusal = admission.allowed ? null : admission.error;
  let resolvedLookupAccounts: AddressesByLookupTableAddress = {};
  if (existing === null && (!admission.allowed || expired()))
    return update({
      status: "failed",
      resourceRef: null,
      nextAction: null,
      error: refusal ?? (expired() ? APPROVAL_EXPIRED : null),
    });
  if (existing === null && admission.allowed) {
    // The async lane's ownership fence, taken before the first provider call: from here a legacy
    // signing pass sees a dispatch mark over an unbound, unsigned attempt and stalls instead of
    // preparing its own proposal or signature over the same build.
    // The requested half of a completed receipt verifies from these contents even after its
    // lookup tables close, so they persist beside the prepared build.
    resolvedLookupAccounts = await resolveRequestedLookupTables(input.unsignedTransaction);
  }
  const progress = () =>
    advanceAsyncCustodyTransaction({
      repository,
      handle,
      authorizeWithin: (tx) => service.repository.assertAsyncDispatchAllowed(tx, scope, claim),
      externalId: claim.attempt.id,
      transaction: getTransactionDecoder().decode(
        getBase64Encoder().encode(input.unsignedTransaction)
      ),
      approvalDeadline,
      allowCreate: admission.allowed,
      cancelRequested:
        claim.operation.cancelRequestedAt !== null ||
        (!admission.allowed && admission.error !== null),
      resolvedLookupAccounts,
      reserve: async (transaction, executionId) => {
        if (!(await service.repository.markAsyncDispatchStarted(scope, claim, transaction)))
          throw conflict("This operation's execution was already claimed");
        await input.reserve(transaction, executionId);
      },
    });
  let row: CustodyAsyncTransactionRow;
  try {
    row = await progress();
  } catch (cause) {
    if (existing !== null) throw cause;
    const refusal = input.refuse(cause);
    if (refusal === null) throw cause;
    return update({ status: "failed", resourceRef: null, nextAction: null, error: refusal });
  }
  const approvalClosed = isStoredDeadlineReached(row.approval_deadline, Date.now());
  const waitingError = refusal ?? (approvalClosed ? APPROVAL_EXPIRED : null);
  switch (row.status) {
    case "prepared":
    case "claimed":
    case "dispatching":
    case "pending":
    case "executing":
      return update({
        status: "awaiting_signature",
        resourceRef: null,
        error: waitingError,
        nextAction: pendingAction(
          row,
          claim.operation.cancelRequestedAt === null && refusal === null && !approvalClosed
        ),
      });
    case "cancelled": {
      const operation = await end(row, {
        status: "cancelled",
        resourceRef: { kind: "custody.async_transaction", id: row.id },
        nextAction: null,
        error: waitingError,
      });
      return operation;
    }
    case "failed": {
      const operation = await end(row, {
        status: "failed",
        resourceRef: { kind: "custody.async_transaction", id: row.id },
        nextAction: null,
        error: refusal ?? custodyFailure(row),
      });
      return operation;
    }
    case "completed":
      return input.settle(row, refusal);
    default: {
      const exhaustive: never = row.status;
      throw new Error(`Unhandled custody execution status: ${exhaustive}`);
    }
  }
}

async function operationAdmission(
  row: CustodyAsyncTransactionRow | null,
  stopped: boolean,
  recordedRefusal: Operation["error"],
  admit: AsyncAdmissionCheck
): Promise<AsyncAdmission> {
  // Only the module knows which persisted errors actually refuse a new effect.
  if (stopped || recordedRefusal !== null) return { allowed: false, error: recordedRefusal };
  if (row === null || row.status === "prepared") return admit("create");
  if (row.status !== "pending" && row.status !== "dispatching")
    return { allowed: false, error: null };
  try {
    return await admit("observe");
  } catch (cause) {
    getLogger().warn({
      event: "sdp_api_custody_async_admission_unavailable",
      execution_id: row.id,
      error_name: cause instanceof Error ? cause.name : "UnknownError",
    });
    // An outage is not a refusal. A prior recovery error cannot authorize cancellation.
    return { allowed: false, error: null };
  }
}

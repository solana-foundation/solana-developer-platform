import { createClusterRpc } from "@sdp/rpc/factory";
import { isTerminalCustodyProposalPhase } from "@sdp/types/custody-proposals";
import type { Operation } from "@sdp/types/operations";
import { getSignatureFromTransaction, getTransactionDecoder } from "@solana/kit";
import { z } from "zod";
import { getDb } from "@/db/client";
import {
  type CustodyAsyncTransactionRow,
  CustodyAsyncTransactionsRepository,
} from "@/db/repositories/custody-async-transactions.repository";
import type { OperationClaim, OperationScope } from "@/db/repositories/operations.repository";
import { AppError, conflict, custodyPolicyRefusalMessage, internalError } from "@/lib/errors";
import { getLogger } from "@/runtime/logger";
import {
  advanceAsyncCustodyTransaction,
  type CustodyAsyncTransactionHandle,
} from "@/services/custody/signing/async-transaction-execution";
import {
  resolveRequestedLookupTables,
  verifiedAsyncTransactionReceipt,
} from "@/services/custody/signing/async-transaction-receipt";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import { createOperationsService } from "@/services/operations.service";
import type { Env } from "@/types/env";
import {
  holdQueuedWithdrawalPdaLease,
  releaseQueuedWithdrawalPdaLease,
  reserveAsyncEarnDeposit,
} from "./async-custody";
import type { PreparedStrategySigningTarget } from "./strategy-transactions.service";

/** Whether an async execution may start now, and the operation error to show when it may not. */
export const asyncAdmissionSchema = z.discriminatedUnion("allowed", [
  z.object({ allowed: z.literal(true) }),
  z.object({
    allowed: z.literal(false),
    error: z.strictObject({ code: z.string(), message: z.string() }).nullable(),
  }),
]);

export type AsyncAdmission = z.infer<typeof asyncAdmissionSchema>;

/**
 * The async lane's ownership fence: a dispatch mark over an attempt with neither signed bytes nor
 * a proposal binding. Only {@link advanceAsyncEarnOperation} marks that state — a legacy signing
 * pass always persists a binding before its own dispatch mark — so a claim in this state belongs
 * to the custody ledger, and a signing pass that reaches it must stall, never sign or propose.
 */
export function isAsyncOwnedAttempt(attempt: OperationClaim["attempt"]): boolean {
  return attempt.executionLane === "async";
}

const EARN_APPROVAL_WINDOW_MS = 24 * 60 * 60_000;
const SWAP_APPROVAL_WINDOW_MS = 5 * 60_000;
const APPROVAL_EXPIRED = {
  code: "CUSTODY_APPROVAL_EXPIRED",
  message: "The approval window for this custody request has closed",
};

/** Anchor the window to acceptance, including time spent queued before provider create. */
function earnApprovalDeadline({ operation, attempt }: OperationClaim): Date {
  if (attempt.executionRequestedAt === null)
    throw internalError("Missing async operation acceptance time");
  const accepted = Date.parse(attempt.executionRequestedAt);
  const window = operation.terms.swap ? SWAP_APPROVAL_WINDOW_MS : EARN_APPROVAL_WINDOW_MS;
  const termsEnd = operation.terms.expiresAt;
  return new Date(Math.min(accepted + window, termsEnd === null ? Infinity : Date.parse(termsEnd)));
}

function custodyFailure(row: CustodyAsyncTransactionRow): NonNullable<Operation["error"]> {
  switch (row.error) {
    case "approval_expired":
      return APPROVAL_EXPIRED;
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
  if (!canApprove || row.status !== "pending" || row.provider_transaction_id === null)
    return { type: "wait", reason: "Waiting for custody provider execution" };
  return {
    type: "sign_in_provider",
    provider: row.binding.provider,
    providerTransactionId: row.provider_transaction_id,
    handoffUrl: null,
    // The approval deadline stays internal for now: previous releases read `sign_in_provider`
    // with a strict schema that rejects `expiresAt`, so a later release starts returning it once
    // every reader accepts it. Expiry is enforced server-side in the meantime.
    instructions: "Approve this transaction with your custody provider",
  };
}

/** The operation owns its attempt; the custody ledger owns provider execution, never SDP broadcast. */
export async function advanceAsyncEarnOperation(input: {
  env: Env;
  scope: OperationScope;
  claim: OperationClaim;
  built: PreparedStrategySigningTarget;
  currentRelease: boolean;
  handle: CustodyAsyncTransactionHandle;
  admit: () => Promise<AsyncAdmission>;
  submitObserved: (
    transaction: string,
    externalId: string
  ) => Promise<NonNullable<Operation["resourceRef"]>>;
}): Promise<Operation> {
  const { env, scope, claim, built, handle } = input;
  const service = createOperationsService(env);
  const update = (change: Parameters<typeof service.transition>[2]) =>
    service.transition(scope, claim, change);
  const repository = new CustodyAsyncTransactionsRepository(getDb(env), scope);
  const existing = await repository.get(claim.attempt.id);
  const approvalDeadline = existing?.approval_deadline ?? earnApprovalDeadline(claim);
  const expired = () => Date.now() >= approvalDeadline.getTime();
  // Even an unavailable admission dependency must not delay expiry cancellation or observation.
  let admission: AsyncAdmission = { allowed: false, error: claim.operation.error };
  if (!expired()) {
    if (existing === null || existing.status === "prepared") admission = await input.admit();
    else if (existing.status !== "completed") {
      try { admission = await input.admit(); }
      catch (error) {
        getLogger().warn({event: "sdp_api_custody_async_admission_unavailable", execution_id: existing.id,
          error_name: error instanceof Error ? error.name : "UnknownError"});
      }
    }
  }
  const refusal = admission.allowed ? null : admission.error;
  let resolvedLookupAccounts: Record<string, string[]> | null = null;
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
    resolvedLookupAccounts = await resolveRequestedLookupTables(
      built.unsigned_transaction,
      createClusterRpc()
    );
  }
  const row = await advanceAsyncCustodyTransaction({
    repository,
    handle,
    externalId: claim.attempt.id,
    transaction: getTransactionDecoder().decode(Buffer.from(built.unsigned_transaction, "base64")),
    approvalDeadline,
    allowCreate: admission.allowed,
    cancelRequested: claim.operation.cancelRequestedAt !== null || (!admission.allowed && admission.error !== null),
    resolvedLookupAccounts,
    reserve: async (transaction, executionId) => {
      if (!(await service.repository.markAsyncDispatchStarted(scope, claim, transaction)))
        throw conflict("This operation's execution was already claimed");
      switch (built.movement) {
        case "earn.deposit":
          return reserveAsyncEarnDeposit(env, scope, built.id)(transaction, executionId);
        case "earn.queued_withdraw_request":
          return holdQueuedWithdrawalPdaLease(built.id, approvalDeadline)(transaction);
        case "earn.withdraw":
        case "earn.queued_withdraw_cancel":
          return;
        default: {
          const exhaustive: never = built.movement;
          throw internalError(`Unknown async Earn movement ${exhaustive}`);
        }
      }
    },
  });
  // A queued withdrawal's PDA lease is held only while its execution can still land: when the
  // execution ends without settling, the nonce is free for the next build immediately, not at
  // the approval deadline.
  const releasePdaLease =
    built.movement === "earn.queued_withdraw_request" &&
    (row.status === "failed" || row.status === "cancelled")
      ? () => releaseQueuedWithdrawalPdaLease(env, built.id)
      : null;
  const approvalClosed = Date.now() >= row.approval_deadline.getTime();
  const waitingError = refusal ?? (approvalClosed ? APPROVAL_EXPIRED : null);
  switch (row.status) {
    case "prepared":
    case "submitting":
    case "pending":
    case "executing":
      return update({
        status: "awaiting_signature",
        resourceRef: null,
        error: waitingError,
        nextAction: pendingAction(row, claim.operation.cancelRequestedAt === null && refusal === null && !approvalClosed),
      });
    case "cancelled": {
      const operation = await update({
        status: "cancelled",
        resourceRef: { kind: "custody.async_transaction", id: row.id },
        nextAction: null,
        error: waitingError,
      });
      await releasePdaLease?.();
      return operation;
    }
    case "failed": {
      const operation = await update({
        status: "failed",
        resourceRef: { kind: "custody.async_transaction", id: row.id },
        nextAction: null,
        error: refusal ?? custodyFailure(row),
      });
      await releasePdaLease?.();
      return operation;
    }
    case "completed":
      return completedOutcome(input, handle, row, refusal, update);
    default: {
      const exhaustive: never = row.status;
      throw new Error(`Unhandled custody execution status: ${exhaustive}`);
    }
  }
}

/**
 * The provider's receipt is Earn's own submission: its exact bytes are recorded as the attempt's
 * signed transaction, then observed into the operation's settlement like any submitted build.
 */
async function completedOutcome(
  input: {
    env: Env;
    scope: OperationScope;
    claim: OperationClaim;
    currentRelease: boolean;
    submitObserved: (
      transaction: string,
      externalId: string
    ) => Promise<NonNullable<Operation["resourceRef"]>>;
  },
  handle: CustodyAsyncTransactionHandle,
  row: CustodyAsyncTransactionRow,
  refusal: Operation["error"],
  update: (
    change: Parameters<ReturnType<typeof createOperationsService>["transition"]>[2]
  ) => Promise<Operation>
): Promise<Operation> {
  const { env, scope, claim } = input;
  const service = createOperationsService(env);
  try {
    const receipt = await verifiedAsyncTransactionReceipt(env, row);
    if (input.currentRelease) {
      const decoded = getTransactionDecoder().decode(Buffer.from(receipt.transaction, "base64"));
      await service.recordSignedAttempt(scope, claim, {
        signedTransaction: receipt.transaction,
        signature: getSignatureFromTransaction(decoded),
        lastValidBlockHeight: receipt.blockHeight,
      });
    }
    const resourceRef = await input.submitObserved(receipt.transaction, row.external_id);
    if (refusal !== null && claim.operation.cancelRequestedAt === null)
      getLogger().fatal({
        event: "sdp_api_custody_async_committed_after_refusal",
        provider: handle.provider,
        execution_id: row.id,
        operation_id: claim.operation.id,
      });
    return update({
      status: "submitted",
      resourceRef,
      error: refusal,
      nextAction: { type: "wait", reason: "Reconciling custody transaction settlement" },
    });
  } catch (error) {
    if (error instanceof AppError && error.code === "CUSTODY_EXECUTION_REFUSED") {
      getLogger().fatal({
        event: "sdp_api_custody_async_operation_refused",
        provider: handle.provider,
        execution_id: row.id,
        operation_id: claim.operation.id,
      });
      return update({
        status: "failed",
        resourceRef: { kind: "custody.async_transaction", id: row.id },
        error: { code: error.code, message: error.message },
        nextAction: null,
      });
    }
    if (!(error instanceof AppError && error.code === "TRANSACTION_FAILED")) throw error;
    return update({
      status: "failed",
      resourceRef: { kind: "custody.async_transaction", id: row.id },
      error: { code: error.code, message: error.message },
      nextAction: null,
    });
  }
}

/** Existing sign-only attempts are drained without creating or broadcasting a replacement. */
export async function routeAsyncEarnOperation(input: {
  env: Env;
  scope: OperationScope;
  claim: OperationClaim;
  built: PreparedStrategySigningTarget;
  currentRelease: boolean;
  custodyWalletId: string | null;
  signedTransaction: string | null;
  observeOnly: boolean;
  admit: () => Promise<AsyncAdmission>;
  submitObserved: (
    transaction: string,
    externalId: string
  ) => Promise<NonNullable<Operation["resourceRef"]>>;
  update: (
    change: import("@/db/repositories/operations.repository").OperationUpdate
  ) => Promise<Operation>;
}): Promise<
  { kind: "continue"; observeOnly: boolean } | { kind: "handled"; operation: Operation }
> {
  const { env, scope, claim, built, custodyWalletId } = input;
  if (custodyWalletId === null) return { kind: "continue", observeOnly: input.observeOnly };
  const custody = new CustodyRuntimeTargets(getDb(env), env);
  const wallet = {
    organizationId: scope.organizationId,
    projectId: scope.projectId,
    custodyWalletId,
  };
  const handle = await custody.asyncTransactionHandle<"earn">(wallet, built.movement);
  if (handle === null) return { kind: "continue", observeOnly: input.observeOnly };
  if (claim.attempt.proposalBinding !== null) {
    // A legacy sign-only attempt keeps its own lane: stored signed bytes are the wallet's own
    // signature over the prepared build, which the legacy observation verifies. One that never
    // dispatched has no provider request to observe or cancel, so it ends instead of waiting.
    if (input.signedTransaction !== null) return { kind: "continue", observeOnly: true };
    if (claim.attempt.dispatchStartedAt === null)
      return {
        kind: "handled",
        operation: await input.update({
          status: "failed",
          resourceRef: null,
          error: {
            code: "SIGNING_REJECTED",
            message: "This sign-only request was never sent; submit the action again",
          },
          nextAction: null,
        }),
      };
    const legacy = await custody.transactionHandle(wallet, built.movement);
    if (legacy.kind !== "transaction_proposer") throw conflict("Legacy signing account changed");
    const request = {
      binding: claim.attempt.proposalBinding,
      unsignedTransaction: built.unsigned_transaction,
    };
    const observed = await legacy.proposer.read(request);
    if (observed?.phase === "pending") await legacy.proposer.cancel(request);
    const ended = observed !== null && isTerminalCustodyProposalPhase(observed.phase);
    return {
      kind: "handled",
      operation: await input.update({
        status: ended ? "failed" : "awaiting_signature",
        resourceRef: null,
        error: ended
          ? {
              code: "SIGNING_REJECTED",
              message: "This legacy sign-only request ended; create a new async operation",
            }
          : null,
        nextAction: ended
          ? null
          : { type: "wait", reason: "Stopping the original sign-only request" },
      }),
    };
  }
  // An async execution's stored bytes are the provider's own receipt, never the wallet's signature
  // over the prepared build, so its recovery always observes the custody ledger's row.
  return {
    kind: "handled",
    operation: await advanceAsyncEarnOperation({
      env,
      scope,
      claim,
      built,
      currentRelease: input.currentRelease,
      handle,
      admit: input.admit,
      submitObserved: input.submitObserved,
    }),
  };
}

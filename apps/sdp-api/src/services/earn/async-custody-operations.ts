import { isTerminalCustodyProposalPhase } from "@sdp/types/custody-proposals";
import { type Operation, operationSchema } from "@sdp/types/operations";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import {
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
} from "@solana/kit";
import { z } from "zod";
import { getDb } from "@/db/client";
import type { CustodyAsyncTransactionRow } from "@/db/repositories/custody-async-transactions.repository";
import type { OperationClaim, OperationScope } from "@/db/repositories/operations.repository";
import { AppError, conflict, internalError } from "@/lib/errors";
import { getLogger } from "@/runtime/logger";
import {
  type AsyncAdmissionCheck,
  advanceAsyncOperation,
} from "@/services/custody/signing/async-operation-execution";
import type { CustodyAsyncTransactionHandle } from "@/services/custody/signing/async-transaction-execution";
import { verifiedAsyncTransactionReceipt } from "@/services/custody/signing/async-transaction-receipt";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import { createOperationsService } from "@/services/operations.service";
import type { Env } from "@/types/env";
import {
  finishAsyncEarnExecution,
  holdQueuedWithdrawalPdaLease,
  reserveAsyncEarnDeposit,
  reserveAsyncEscrowRecovery,
} from "./async-custody";
import { recordNetworkFee } from "./network-fees";
import type { PreparedStrategySigningTarget } from "./strategy-transactions.service";

/** The explicit execution lane owns recovery independently of stored receipt bytes. */
export function isAsyncOwnedAttempt(attempt: OperationClaim["attempt"]): boolean {
  return attempt.executionLane === "async";
}

const EARN_APPROVAL_WINDOW_MS = 24 * 60 * 60_000;
const SWAP_APPROVAL_WINDOW_MS = 5 * 60_000;
/** Anchor the window to acceptance, including time spent queued before provider create. */
function earnApprovalDeadline({ operation, attempt }: OperationClaim): Date {
  if (attempt.executionRequestedAt === null)
    throw internalError("Missing async operation acceptance time");
  const accepted = parseStoredTimestamp(attempt.executionRequestedAt);
  if (!Number.isFinite(accepted)) throw internalError("Unreadable async operation acceptance time");
  const window = operation.terms.swap ? SWAP_APPROVAL_WINDOW_MS : EARN_APPROVAL_WINDOW_MS;
  return new Date(accepted + window);
}

export async function advanceAsyncEarnOperation(input: {
  env: Env;
  scope: OperationScope;
  claim: OperationClaim;
  built: PreparedStrategySigningTarget;
  currentRelease: boolean;
  handle: CustodyAsyncTransactionHandle;
  admit: AsyncAdmissionCheck;
  submitObserved: (
    transaction: string,
    externalId: string
  ) => Promise<NonNullable<Operation["resourceRef"]>>;
}): Promise<Operation> {
  const { env, scope, claim, built, handle } = input;
  const service = createOperationsService(env);
  return advanceAsyncOperation({
    env,
    scope,
    claim,
    handle,
    unsignedTransaction: built.unsigned_transaction,
    approvalDeadline: () => earnApprovalDeadline(claim),
    admit: input.admit,
    recordedRefusal: claim.attempt.executionRefusal,
    reserve: async (transaction, executionId) => {
      switch (built.movement) {
        case "earn.deposit":
          return reserveAsyncEarnDeposit(env, scope, built.id)(transaction, executionId);
        case "earn.queued_withdraw_request":
          return holdQueuedWithdrawalPdaLease(built.id)(transaction);
        case "earn.withdraw":
          return;
        case "earn.queued_withdraw_cancel":
          if (input.currentRelease) return;
          return reserveAsyncEscrowRecovery(transaction, scope, built.id);
        default: {
          const exhaustive: never = built.movement;
          throw internalError(`Unknown async Earn movement ${exhaustive}`);
        }
      }
    },
    finish: (tx, row) => finishAsyncEarnExecution(tx, scope, claim, row),
    settle: (row, refusal) =>
      completedOutcome(input, handle, row, refusal, (change) =>
        service.transition(scope, claim, change, (tx) =>
          finishAsyncEarnExecution(tx, scope, claim, row)
        )
      ),
    refuse: (cause) => {
      if (!(cause instanceof AppError)) return null;
      if (cause.code === "VAULT_EXPOSURE_CAP")
        return { code: "DEPOSIT_REFUSED", message: cause.message };
      if (
        cause.code === "CONFLICT" &&
        cause.details?.reason === "queued_withdrawal_lease_unavailable"
      )
        return {
          code: "TRANSACTION_EXPIRED",
          message: "The prepared withdrawal reservation is no longer usable",
        };
      return null;
    },
  });
}

function receiptEvidence(built: PreparedStrategySigningTarget, currentRelease: boolean) {
  const action = currentRelease ? "earn.redemption_release" : built.movement;
  switch (action) {
    case "earn.redemption_release":
      return "events";
    case "earn.queued_withdraw_request":
      return built.mechanism === "operator_redemption" ? "timestamp" : "receipt";
    case "earn.deposit":
    case "earn.withdraw":
    case "earn.queued_withdraw_cancel":
      return "receipt";
    default: {
      const exhaustive: never = action;
      throw internalError(`Unknown async Earn action ${exhaustive}`);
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
    built: PreparedStrategySigningTarget;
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
    const receipt = await verifiedAsyncTransactionReceipt(
      env,
      row,
      receiptEvidence(input.built, input.currentRelease)
    );
    const executed = getTransactionDecoder().decode(getBase64Encoder().encode(receipt.transaction));
    if (input.currentRelease) {
      await service.recordSignedAttempt(scope, claim, {
        signedTransaction: receipt.transaction,
        signature: getSignatureFromTransaction(executed),
        lastValidBlockHeight: input.built.last_valid_block_height,
      });
    }
    const resourceRef = await input.submitObserved(receipt.transaction, row.external_id);
    const { staticAccounts } = getCompiledTransactionMessageDecoder().decode(executed.messageBytes);
    const { feeLamports, blockTime } = receipt.finalizedContext;
    await recordNetworkFee(
      env,
      { id: claim.attempt.id, organizationId: scope.organizationId },
      { fee: feeLamports, accountKeys: staticAccounts, blockTime }
    );
    if (refusal !== null)
      getLogger().fatal({
        event: "sdp_api_custody_async_committed_after_refusal",
        provider: handle.provider,
        execution_id: row.id,
        operation_id: claim.operation.id,
      });
    return update({
      status: claim.operation.status === "settling" ? "settling" : "submitted",
      resourceRef,
      error: refusal,
      nextAction: { type: "wait", reason: "Reconciling custody transaction settlement" },
    });
  } catch (error) {
    if (
      !(error instanceof AppError) ||
      (error.code !== "CUSTODY_EXECUTION_REFUSED" && error.code !== "TRANSACTION_FAILED")
    )
      throw error;
    if (error.code === "CUSTODY_EXECUTION_REFUSED") {
      if (claim.operation.status === "settling" && claim.operation.error?.code === error.code)
        return claim.operation;
      getLogger().fatal({
        event: "sdp_api_custody_async_operation_refused",
        provider: handle.provider,
        execution_id: row.id,
        operation_id: claim.operation.id,
      });
      // A disputed receipt can still represent a landed effect. Keep the same
      // operation and all holds open for audited resolution, including on rollback.
      return update({
        status: "settling",
        resourceRef: null,
        error: { code: error.code, message: error.message },
        nextAction: {
          type: "wait",
          reason: "Contact support to reconcile the disputed custody transaction.",
        },
      });
    }
    return update({
      status: "failed",
      resourceRef: { kind: "custody.async_transaction", id: row.id },
      error: { code: error.code, message: error.message },
      nextAction: null,
    });
  }
}

const asyncRouteSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("continue"), observeOnly: z.boolean() }),
  z.object({ kind: z.literal("handled"), operation: operationSchema }),
]);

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
  admit: AsyncAdmissionCheck;
  submitObserved: (
    transaction: string,
    externalId: string
  ) => Promise<NonNullable<Operation["resourceRef"]>>;
  update: (
    change: import("@/db/repositories/operations.repository").OperationUpdate
  ) => Promise<Operation>;
}): Promise<z.infer<typeof asyncRouteSchema>> {
  const { env, scope, claim, built, custodyWalletId } = input;
  if (custodyWalletId === null) return { kind: "continue", observeOnly: input.observeOnly };
  const custody = new CustodyRuntimeTargets(getDb(env), env);
  const wallet = {
    organizationId: scope.organizationId,
    projectId: scope.projectId,
    custodyWalletId,
  };
  const handle = await custody.asyncTransactionHandle<"earn">(wallet, built.movement);
  if (handle === null) {
    if (isAsyncOwnedAttempt(claim.attempt))
      throw conflict("Restore the async custody provider to observe this execution");
    return { kind: "continue", observeOnly: input.observeOnly };
  }
  if (claim.attempt.executionLane === "sync" && input.signedTransaction !== null)
    return { kind: "continue", observeOnly: true };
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

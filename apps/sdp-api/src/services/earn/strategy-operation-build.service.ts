import {
  type Operation,
  type OperationSource,
  preparedWithdrawalOption,
} from "@sdp/types/operations";
import { getDb } from "@/db/client";
import { isCurrentRedemptionReleaseBuild } from "@/db/repositories/earn-redemption-release.repository";
import type {
  OperationClaim,
  OperationScope,
  OperationSignedAttempt,
} from "@/db/repositories/operations.repository";
import { conflict, internalError, notFound } from "@/lib/errors";
import type { Env } from "@/types/env";
import {
  requirePreparedQueuedStrategyTransaction,
  submitPreparedQueuedStrategyAction,
} from "./strategy-queued-operations.service";
import { submitCurrentRedemptionRelease } from "./strategy-redemption-release.service";
import {
  type PreparedStrategySigningTarget,
  requirePreparedStrategyTransaction,
  type StrategyTransactionScope,
  submitPreparedStrategyTransaction,
} from "./strategy-transactions.service";
import { verifySignedWalletTransaction } from "./vault-wallet.service";

/** Resolve the exact stored build for every transaction step through one seam. */
export async function readEarnOperationBuild(
  env: Env,
  scope: OperationScope,
  operation: Operation,
  reference: Operation["buildRef"]
) {
  const queued = reference?.kind === "earn.queued_transaction";
  if (reference?.kind !== "earn.strategy_transaction" && !queued)
    throw conflict("Operation has no prepared transaction to submit");
  const table = queued ? "earn_wallet_withdrawal_request_transactions" : "earn_wallet_transactions";
  const source = await getDb(env).queryOne<{
    custody_wallet_id: string | null;
    owner_address: string;
    source: OperationSource;
  }>(
    `SELECT prepared.custody_wallet_id, prepared.owner_address, operation.source
     FROM ${table} prepared JOIN operations operation
       ON operation.id = ? AND operation.organization_id = prepared.organization_id
       AND operation.project_id = prepared.project_id AND operation.environment = prepared.environment
     WHERE prepared.id = ? AND prepared.organization_id = ? AND prepared.project_id = ? AND prepared.environment = ?`,
    [operation.id, reference.id, scope.organizationId, scope.projectId, scope.environment]
  );
  if (source === null) throw notFound("Prepared strategy transaction");
  if (
    "walletId" in source.source
      ? source.source.walletId !== source.custody_wallet_id
      : source.custody_wallet_id !== null || source.source.ownerAddress !== source.owner_address
  ) {
    throw conflict("Prepared transaction does not match the operation source");
  }
  const transactionScope: StrategyTransactionScope = {
    ...scope,
    custodyWalletId: source.custody_wallet_id,
  };
  if (queued) {
    const row = await requirePreparedQueuedStrategyTransaction(env, transactionScope, reference.id);
    const currentRelease = isCurrentRedemptionReleaseBuild(row);
    // A recovery runs only as the route the caller reviewed, never as a listed alternative.
    const reviewed = preparedWithdrawalOption(operation);
    const reviewedRecovery = currentRelease
      ? reviewed?.id === "release_current_redemption" &&
        reviewed.mechanism === "release_current_redemption" &&
        operation.terms.inputAmount === null &&
        operation.terms.estimate === null &&
        operation.terms.minimum === null
      : row.mechanism === "solver_queue" &&
        row.withdrawal_request_id !== null &&
        reviewed?.id === `recover_expired_escrow:${row.withdrawal_request_id}` &&
        reviewed.mechanism === "recover_expired_escrow";
    if (
      operation.intent.kind !== "earn.withdraw" ||
      (row.action === "cancel" &&
        (operation.intent.amount.kind !== "all" ||
          row.position_id !== operation.intent.positionId ||
          !reviewedRecovery))
    )
      throw conflict("Prepared transaction does not match the operation action");
    const target: PreparedStrategySigningTarget = {
      ...row,
      fee_mode: row.fee_mode ?? "wallet",
      movement:
        row.action === "cancel" ? "earn.queued_withdraw_cancel" : "earn.queued_withdraw_request",
      swapFundedDeposit: false,
    };
    return { target, transactionScope, currentRelease, queued };
  }
  const row = await requirePreparedStrategyTransaction(env, transactionScope, reference.id);
  if ((row.direction === "deposit") !== (operation.intent.kind === "earn.deposit")) {
    throw conflict("Prepared transaction does not match the operation action");
  }
  if (operation.intent.kind === "earn.deposit") {
    if (row.strategy_id !== operation.intent.strategyId)
      throw conflict("Prepared transaction does not match the operation strategy");
  }
  const target: PreparedStrategySigningTarget = {
    ...row,
    movement: row.direction === "deposit" ? "earn.deposit" : "earn.withdraw",
    swapFundedDeposit:
      operation.intent.kind === "earn.deposit" && operation.intent.amount.mint !== row.token_mint,
  };
  return { target, transactionScope, currentRelease: false, queued };
}

/** Wallet submissions, custody and finalized history all bind the same signed attempt. */
export async function verifyEarnOperationSignature(
  target: PreparedStrategySigningTarget,
  signedTransaction: string
): Promise<OperationSignedAttempt> {
  const signed = await verifySignedWalletTransaction(target, signedTransaction);
  return {
    signedTransaction: signed.signedTransactionBase64,
    signature: signed.signature,
    lastValidBlockHeight: target.last_valid_block_height,
  };
}

/** Only an operation claim can consume the stored build. */
export async function resolveEarnOperationBuild(
  env: Env,
  scope: OperationScope,
  claim: OperationClaim
) {
  const { attempt } = claim;
  const build = await readEarnOperationBuild(env, scope, claim.operation, attempt.buildRef);
  const { target, transactionScope } = build;
  const { walletReceipt } = claim;
  if (
    walletReceipt !== undefined &&
    (attempt.executionLane !== "sync" ||
      !attempt.observationOnly ||
      attempt.signedTransaction === null ||
      transactionScope.custodyWalletId !== null ||
      attempt.dispatchStartedAt !== null)
  )
    throw internalError("Finalized wallet transaction lost its observation restriction");

  async function submit(signedTransaction: string, broadcast: boolean, asyncExecutionId?: string) {
    const dispatch = { signedTransaction, broadcast, asyncExecutionId, walletReceipt };
    if (build.currentRelease)
      return submitCurrentRedemptionRelease(env, {
        scope,
        buildId: target.id,
        attemptId: attempt.id,
        ...dispatch,
      });
    const actor = {
      ...scope,
      userId: attempt.principal.kind === "member" ? attempt.principal.userId : null,
      apiKeyId: attempt.principal.kind === "api_key" ? attempt.principal.apiKeyId : null,
    };
    const input = {
      transactionId: target.id,
      custodyWalletId: transactionScope.custodyWalletId,
      ...dispatch,
    };
    if (build.queued) {
      const submitted = await submitPreparedQueuedStrategyAction(env, {
        ...input,
        clientRequestId: attempt.id,
        actor,
      });
      return submitted.resourceRef;
    }
    const submitted = await submitPreparedStrategyTransaction(env, {
      ...input,
      ...actor,
      requestId: attempt.id,
    });
    return { kind: "earn.movement", id: submitted.movement.id };
  }
  return { target, transactionScope, currentRelease: build.currentRelease, submit };
}

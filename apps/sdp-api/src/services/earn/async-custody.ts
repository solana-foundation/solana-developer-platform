import { currentClusterScope } from "@sdp/rpc/scope";
import {
  CUSTODY_ASYNC_ENDED_STATUSES,
  type CustodyFinalizedContext,
} from "@sdp/types/custody-async-transactions";
import type { MovementOf } from "@sdp/types/movements";
import { getBase64Encoder, getSignatureFromTransaction, getTransactionDecoder } from "@solana/kit";
import { asTransactionalClient, type DatabaseExecutor, getDb } from "@/db/client";
import { sqlLiteralList } from "@/db/postgres-utils";
import {
  type CustodyAsyncTransactionRow,
  CustodyAsyncTransactionsRepository,
} from "@/db/repositories/custody-async-transactions.repository";
import { lockVaultDepositWrites } from "@/db/repositories/earn-movements.repository";
import type { OperationClaim, OperationScope } from "@/db/repositories/operations.repository";
import { conflict, internalError } from "@/lib/errors";
import { asyncTransactionFingerprint } from "@/services/custody/signing/async-transaction-execution";
import { verifiedAsyncTransactionReceipt } from "@/services/custody/signing/async-transaction-receipt";
import type { Env } from "@/types/env";
import { ledgerVaultExposureGate } from "./vault-exposure";
import { verifySignedWalletTransaction } from "./vault-wallet.service";

interface Scope {
  organizationId: string;
  projectId: string;
  custodyWalletId: string | null;
}
interface Build {
  id: string;
  owner_address: string;
  fee_payer: string | null;
  unsigned_transaction: string;
  last_valid_block_height: string;
}

/** Verified wallet receipts are observation-only and never enter custody. */
export interface EarnTransactionDispatch {
  signedTransaction: string;
  broadcast?: boolean;
  asyncExecutionId?: string;
  walletReceipt?: CustodyFinalizedContext;
}

/** External execution is consumed only after its immutable action and successful finalized receipt match. */
export async function verifyEarnTransactionSubmission(
  env: Env,
  scope: Scope,
  built: Build,
  input: EarnTransactionDispatch,
  movement: MovementOf<"earn">
) {
  if (
    input.walletReceipt !== undefined &&
    (scope.custodyWalletId !== null ||
      input.broadcast !== false ||
      input.asyncExecutionId !== undefined)
  )
    throw internalError(
      "A wallet receipt only permits observation of the signed owner transaction"
    );
  if (input.asyncExecutionId === undefined)
    return {
      ...(await verifySignedWalletTransaction(built, input.signedTransaction)),
      lastValidBlockHeight: built.last_valid_block_height,
      finalizedExecution: input.walletReceipt ?? null,
    };
  if (input.broadcast !== false)
    throw internalError("Provider-owned transactions cannot be submitted by SDP");
  const row = await new CustodyAsyncTransactionsRepository(getDb(env), scope).get(
    input.asyncExecutionId
  );
  const requested = getTransactionDecoder().decode(
    getBase64Encoder().encode(built.unsigned_transaction)
  );
  if (
    row === null ||
    row.custody_wallet_id !== scope.custodyWalletId ||
    row.movement !== movement ||
    row.binding.sourceAddress !== built.owner_address ||
    row.fingerprint !== asyncTransactionFingerprint(requested)
  )
    throw conflict("Custody execution does not match the prepared strategy action");
  const receipt = await verifiedAsyncTransactionReceipt(env, row);
  if (receipt.transaction !== input.signedTransaction)
    throw conflict("Custody execution receipt changed");
  const bytes = Uint8Array.from(getBase64Encoder().encode(receipt.transaction));
  return {
    bytes,
    signature: getSignatureFromTransaction(getTransactionDecoder().decode(bytes)),
    signedTransactionBase64: receipt.transaction,
    // Recovery compares this to the prepared build's blockhash cutoff, never to the executed
    // transaction's inclusion height, which the custody ledger already records beside the receipt.
    lastValidBlockHeight: built.last_valid_block_height,
    finalizedExecution: receipt.finalizedContext,
  };
}

/** Reservation and the generic execution identity commit together before the provider can spend. */
export function reserveAsyncEarnDeposit(
  env: Env,
  scope: { organizationId: string; projectId: string },
  buildId: string
) {
  return async (transaction: DatabaseExecutor, executionId: string) => {
    const db = asTransactionalClient(transaction);
    const build = await db.queryOne<{
      provider: string;
      vault_address: string;
      amount_requested: string;
    }>(
      `SELECT provider, vault_address, amount_requested FROM earn_wallet_transactions
       WHERE id = ? AND organization_id = ? AND project_id = ? AND environment = ? AND direction = 'deposit'`,
      [buildId, scope.organizationId, scope.projectId, currentClusterScope().environment]
    );
    if (build === null) throw conflict("Async deposit build is unavailable");
    await lockVaultDepositWrites(db, {
      environment: currentClusterScope().environment,
      provider: build.provider,
      vaultAddress: build.vault_address,
    });
    await ledgerVaultExposureGate(env, {
      provider: build.provider,
      vaultAddress: build.vault_address,
      amount: build.amount_requested,
    })(transaction);
    await db.execute(
      `INSERT INTO earn_async_deposit_reservations
      (execution_id, organization_id, project_id, environment, provider, vault_address, amount, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'active')`,
      [
        executionId,
        scope.organizationId,
        scope.projectId,
        currentClusterScope().environment,
        build.provider,
        build.vault_address,
        build.amount_requested,
      ]
    );
  };
}

/** Hold the PDA beyond approval expiry until nonexecution or request recording releases it. */
export function holdQueuedWithdrawalPdaLease(buildId: string) {
  return async (transaction: DatabaseExecutor) => {
    const db = asTransactionalClient(transaction);
    const reservation = await db.queryOne<{ id: string }>(
      "SELECT id FROM earn_vault_withdrawal_request_reservations WHERE id = ? AND environment = ? AND NOT custody_held FOR UPDATE",
      [buildId, currentClusterScope().environment]
    );
    if (reservation === null)
      throw conflict("Queued withdrawal reservation is unavailable", {
        reason: "queued_withdrawal_lease_unavailable",
      });
    await db.execute(
      `UPDATE earn_vault_withdrawal_request_reservations
       SET custody_held = TRUE, expires_at = ?, last_valid_block_height = NULL WHERE id = ? AND environment = ?`,
      ["9999-12-31T23:59:59.999Z", buildId, currentClusterScope().environment]
    );
    const changed = await db.execute(
      `UPDATE earn_vault_withdrawal_request_pda_leases
          SET custody_held = TRUE, expires_at = ?, last_valid_block_height = NULL
        WHERE lease_token = ? AND environment = ? AND NOT occupied AND NOT custody_held`,
      ["9999-12-31T23:59:59.999Z", buildId, currentClusterScope().environment]
    );
    if (changed !== 1)
      throw conflict("Queued withdrawal PDA lease is unavailable", {
        reason: "queued_withdrawal_lease_unavailable",
      });
  };
}

/** The request row serializes distinct operation attempts targeting one solver escrow. */
export async function reserveAsyncEscrowRecovery(
  tx: DatabaseExecutor,
  scope: OperationScope,
  buildId: string
): Promise<void> {
  const held = await tx.execute(
    `UPDATE earn_vault_withdrawal_requests request
        SET async_cancel_build_id = build.id
       FROM earn_wallet_withdrawal_request_transactions build
      WHERE build.id = ? AND build.organization_id = ? AND build.project_id = ? AND build.environment = ?
        AND build.operation_only AND build.action = 'cancel' AND build.mechanism = 'solver_queue'
        AND build.consumed_action_id IS NULL AND build.withdrawal_request_id = request.id
        AND request.organization_id = build.organization_id AND request.environment = build.environment
        AND request.project_id = build.project_id AND request.position_id = build.position_id
        AND request.custody_wallet_id = build.custody_wallet_id AND request.request_address = build.request_address
        AND request.mechanism = 'solver_queue' AND request.status = 'expired_cancelable'
        AND request.async_cancel_build_id IS NULL`,
    [buildId, scope.organizationId, scope.projectId, scope.environment]
  );
  if (held !== 1)
    throw conflict("Withdrawal recovery is unavailable or already reserved", {
      reason: "queued_withdrawal_lease_unavailable",
    });
}

/** Earn's terminal hook runs with the operation transition, retaining all uncertain landed effects. */
export async function finishAsyncEarnExecution(
  tx: DatabaseExecutor,
  scope: OperationScope,
  claim: OperationClaim,
  row: CustodyAsyncTransactionRow
): Promise<void> {
  if (claim.attempt.buildRef?.kind !== "earn.queued_transaction") return;
  const safe = await tx.queryOne(
    `SELECT 1 FROM custody_async_transactions
       WHERE id = ? AND external_id = ? AND organization_id = ? AND project_id = ? AND environment = ?
         AND (status IN (${sqlLiteralList(CUSTODY_ASYNC_ENDED_STATUSES)}) OR verification_status = 'failed')`,
    [row.id, claim.attempt.id, scope.organizationId, scope.projectId, scope.environment]
  );
  if (safe === null) return;
  const key = [claim.attempt.buildRef.id, scope.environment];
  if (row.movement === "earn.queued_withdraw_cancel") {
    await tx.execute(
      `UPDATE earn_vault_withdrawal_requests SET async_cancel_build_id = NULL
       WHERE id = (SELECT withdrawal_request_id FROM earn_wallet_withdrawal_request_transactions WHERE id = ?)
         AND environment = ? AND async_cancel_build_id = ? AND organization_id = ? AND project_id = ?`,
      [...key, claim.attempt.buildRef.id, scope.organizationId, scope.projectId]
    );
    return;
  }
  await tx.execute(
    `UPDATE earn_vault_withdrawal_request_reservations SET custody_held = FALSE
     WHERE id = ? AND environment = ? AND custody_held`,
    key
  );
  await tx.execute(
    "DELETE FROM earn_vault_withdrawal_request_reservations WHERE id = ? AND environment = ?",
    key
  );
  await tx.execute(
    `UPDATE earn_vault_withdrawal_request_pda_leases SET custody_held = FALSE
     WHERE lease_token = ? AND environment = ? AND NOT occupied AND custody_held`,
    key
  );
  await tx.execute(
    `DELETE FROM earn_vault_withdrawal_request_pda_leases
      WHERE lease_token = ? AND environment = ? AND NOT occupied`,
    key
  );
}

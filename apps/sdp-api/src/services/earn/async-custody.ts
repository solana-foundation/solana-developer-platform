import { currentClusterScope } from "@sdp/rpc/scope";
import type { MovementOf } from "@sdp/types/movements";
import { getSignatureFromTransaction, getTransactionDecoder } from "@solana/kit";
import { asTransactionalClient, type DatabaseExecutor, getDb } from "@/db/client";
import { CustodyAsyncTransactionsRepository } from "@/db/repositories/custody-async-transactions.repository";
import { lockVaultDepositWrites } from "@/db/repositories/earn-movements.repository";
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

/** External execution is consumed only after its immutable action and successful finalized receipt match. */
export async function verifyEarnTransactionSubmission(
  env: Env,
  scope: Scope,
  built: Build,
  input: {
    signedTransaction: string;
    broadcast?: boolean;
    asyncExecutionId?: string;
  },
  movement: MovementOf<"earn">
) {
  if (input.asyncExecutionId === undefined)
    return {
      ...(await verifySignedWalletTransaction(built, input.signedTransaction)),
      lastValidBlockHeight: built.last_valid_block_height,
    };
  if (input.broadcast !== false)
    throw internalError("Provider-owned transactions cannot be submitted by SDP");
  const row = await new CustodyAsyncTransactionsRepository(getDb(env), scope).get(
    input.asyncExecutionId
  );
  const requested = getTransactionDecoder().decode(
    Buffer.from(built.unsigned_transaction, "base64")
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
  const bytes = Uint8Array.from(Buffer.from(receipt.transaction, "base64"));
  return {
    bytes,
    signature: getSignatureFromTransaction(getTransactionDecoder().decode(bytes)),
    signedTransactionBase64: receipt.transaction,
    // Recovery compares this to the prepared build's blockhash cutoff, never to the executed
    // transaction's inclusion height, which the custody ledger already records beside the receipt.
    lastValidBlockHeight: built.last_valid_block_height,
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

/**
 * Holds a queued withdrawal's PDA lease for an execution the custody provider owns. No SDP
 * broadcast height protects the nonce — the provider submits on its own schedule — so the lease
 * runs to the approval deadline with its height released, which the expired-lease reclaim and
 * the build cleanup both read. Past the deadline both are self-healing again.
 */
export function holdQueuedWithdrawalPdaLease(buildId: string, approvalDeadline: Date) {
  return async (transaction: DatabaseExecutor) => {
    const db = asTransactionalClient(transaction);
    const changed = await db.execute(
      `UPDATE earn_vault_withdrawal_request_pda_leases
          SET expires_at = ?, last_valid_block_height = NULL
        WHERE lease_token = ? AND NOT occupied`,
      [approvalDeadline.toISOString(), buildId]
    );
    if (changed !== 1) throw conflict("Queued withdrawal PDA lease is unavailable");
  };
}

/** Frees a held PDA lease once its execution ends without landing, so a new build may claim the nonce. */
export async function releaseQueuedWithdrawalPdaLease(env: Env, buildId: string): Promise<void> {
  await getDb(env).execute(
    `DELETE FROM earn_vault_withdrawal_request_pda_leases
      WHERE lease_token = ? AND NOT occupied`,
    [buildId]
  );
}

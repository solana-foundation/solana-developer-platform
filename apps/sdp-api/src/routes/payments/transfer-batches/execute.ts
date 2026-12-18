import { simulateTransaction } from "@sdp/rpc/solana";
import { getBase64EncodedWireTransaction, getTransactionEncoder } from "@solana/kit";
import { partiallySignTransactionMessageWithSigners } from "@solana/signers";
import { asTransactionalClient, type DatabaseClient, getDb } from "@/db/client";
import type {
  PaymentTransferBatchesRepository,
  PaymentTransferRecipientRow,
} from "@/db/repositories/payment-transfer-batches.repository";
import { transferBatchChunkAuditIntentId } from "@/db/repositories/payment-transfer-batches.repository";
import { createPostgresPaymentTransferBatchesRepository } from "@/db/repositories/payment-transfer-batches.repository.postgres";
import { generatePaymentTransferId } from "@/db/repositories/payments.repository";
import { createPostgresPaymentsRepository } from "@/db/repositories/payments.repository.postgres";
import { internalError, transactionFailed } from "@/lib/errors";
import { createTenantScope } from "@/lib/tenant-scope";
import { type AppContext, getPaymentsRepository } from "@/routes/payments/context";
import { logEvent } from "@/runtime/money-path-events";
import { type AuditIntent, AuditService, criticalOutcomeEntry } from "@/services/audit.service";
import {
  callerInsufficientFundsError,
  simulatedInsufficientFundsError,
} from "@/services/fee-payment-errors";
import { signWithFreshBlockhash } from "@/services/payments/sign-with-fresh-blockhash";
import { createTransferSignedSubmissionStore } from "@/services/payments/signed-submission";
import { SPONSORED_WALLET_FEE_LAMPORTS } from "@/services/payments/sponsored-fee";
import type { SponsorshipFeePayment } from "@/services/sponsorship.service";
import {
  isDefiniteSubmissionError,
  submitSponsoredTransaction,
} from "@/services/sponsorship-submission";
import type { TransactionChunk } from "./transaction";
import type { ResolvedBatchRequest } from "./types";

/**
 * Updates the recipient rows belonging to one chunk and returns the updated
 * rows keyed by recipient index. Callers apply the result to the shared
 * recipient map via applyRecipientRowUpdates once the write is durable —
 * transactional callers must wait for commit so a rollback never leaves the
 * map claiming a link the database does not have.
 *
 * @param params.repository - Batches repository to write through; pass a
 * transaction-bound repository to compose with other writes.
 * @param params.recipientsByIndex - Recipient-index map shared across chunks (read only here).
 * @param params.recipientIndexes - Recipient indexes owned by this chunk.
 * @param params.transferId - Transfer row the recipients are linked to, or null when the chunk failed before its transfer row existed.
 * @param params.status - New recipient status.
 * @param params.error - Failure detail, or null.
 * @param params.requireUnsentFor - Link CAS: a recipient another writer failed, linked or claimed for another attempt throws.
 * @returns Updated recipient rows keyed by recipient index.
 */
export async function updateRecipientRows(params: {
  repository: PaymentTransferBatchesRepository;
  recipientsByIndex: Map<number, PaymentTransferRecipientRow>;
  recipientIndexes: number[];
  organizationId: string;
  projectId: string;
  transferId: string | null;
  status: PaymentTransferRecipientRow["status"];
  error: string | null;
  /** Update only recipients still unsent and owned by this attempt; any other makes this throw. */
  requireUnsentFor?: { attemptId: string };
}): Promise<Map<number, PaymentTransferRecipientRow>> {
  const targets = params.recipientIndexes.map((index) => {
    const existing = params.recipientsByIndex.get(index);
    if (!existing) {
      throw internalError("Transfer batch recipient row is missing");
    }
    return { index, id: existing.id };
  });

  const updatedRows = await params.repository.updateTransferRecipientsStatus({
    recipientIds: targets.map((target) => target.id),
    organizationId: params.organizationId,
    projectId: params.projectId,
    transferId: params.transferId,
    status: params.status,
    error: params.error,
    requireUnsentFor: params.requireUnsentFor,
  });

  const updatedById = new Map(updatedRows.map((row) => [row.id, row]));
  const updatesByIndex = new Map<number, PaymentTransferRecipientRow>();
  for (const target of targets) {
    const updated = updatedById.get(target.id);
    if (!updated) {
      throw internalError("Transfer batch recipient row not found for update");
    }
    updatesByIndex.set(target.index, updated);
  }

  return updatesByIndex;
}

/**
 * Applies committed recipient-row updates to the shared recipient map.
 *
 * @param recipientsByIndex - Mutable recipient-index map shared across chunks.
 * @param updates - Updated rows keyed by recipient index.
 */
export function applyRecipientRowUpdates(
  recipientsByIndex: Map<number, PaymentTransferRecipientRow>,
  updates: Map<number, PaymentTransferRecipientRow>
): void {
  for (const [index, row] of updates) {
    recipientsByIndex.set(index, row);
  }
}

/**
 * Signs and submits one transaction chunk without awaiting on-chain
 * confirmation: the pending-transfers job finalizes the chunk later.
 * Simulation or send failures settle the chunk as failed instead of throwing.
 * The transfer row and its recipient links are written in ONE transaction so
 * a processing chunk transfer always has linked recipients, and only while
 * every one of them is still pending with no transfer — the invariant
 * settleTransferBatch enforces when the pending-transfers job settles it.
 * The exact signed bytes and signature are persisted before the durable start
 * marker and first broadcast. Once that marker may exist, failures remain
 * processing for reconciliation rather than falsely failing the recipients.
 * The audit ledger admits each chunk before its bytes can reach the chain, as
 * it does a single transfer (APE-425): a refused intent fails the chunk unsent,
 * and a refusal or failed send closes it as a failure. A chunk that may have
 * been sent is closed by the pending-transfers job from its chain verdict,
 * since RPC accepting it is not one.
 *
 * @param params.resolved - Resolved batch request.
 * @param params.chunk - Chunk to sign and submit.
 * @param params.recipientsByIndex - Mutable recipient-index map shared across chunks.
 * @param params.feePayment - Fee-payment adapter used to sponsor and send.
 */
export async function executeChunk(params: {
  c: AppContext;
  resolved: ResolvedBatchRequest;
  chunk: TransactionChunk;
  recipientsByIndex: Map<number, PaymentTransferRecipientRow>;
  feePayment: SponsorshipFeePayment;
  lastValidBlockHeight: bigint;
  /** The attempt whose recipients this chunk may link (PreparedBatchChunks.attemptId). */
  attemptId: string;
}): Promise<void> {
  const { c, resolved, chunk } = params;
  const partiallySigned = await signWithFreshBlockhash({
    blockhash: chunk.message.lifetimeConstraint.blockhash,
    sign: () => partiallySignTransactionMessageWithSigners(chunk.message),
  });
  const serializedTx = getBase64EncodedWireTransaction(partiallySigned);
  const txBytes = new Uint8Array(getTransactionEncoder().encode(partiallySigned));
  const recipientRows = chunk.recipientIndexes.map((index) => {
    const row = params.recipientsByIndex.get(index);
    if (!row) {
      throw internalError("Transfer batch recipient row is missing");
    }
    return row;
  });

  const firstRecipient = recipientRows[0];
  const linkedTransfer = await getDb(c.env).transaction(async (tx) => {
    const txClient = asTransactionalClient(tx);
    const created = await createPostgresPaymentsRepository(
      txClient,
      createTenantScope({
        organizationId: resolved.scope.auth.organizationId,
        projectId: resolved.projectId,
      })
    ).createTransfer({
      id: generatePaymentTransferId(),
      organizationId: resolved.scope.auth.organizationId,
      projectId: resolved.projectId,
      custodyWalletId: resolved.sourceWallet.id,
      walletId: resolved.sourceWallet.walletId,
      counterpartyId: recipientRows.length === 1 ? firstRecipient.counterparty_id : null,
      sourceAddress: resolved.sourceAddress,
      destinationAddress: recipientRows.length === 1 ? firstRecipient.destination_address : null,
      token: resolved.tokenContext.token,
      amount: chunk.amount,
      memo: null,
      type: "transfer_batch",
      direction: "outbound",
      status: "processing",
      provider: null,
      providerReference: null,
      deliveryMode: null,
      fiatCurrency: null,
      fiatAmount: null,
      providerData: {
        batchRecipientCount: recipientRows.length,
        recipientIds: recipientRows.map((row) => row.id),
      },
      serializedTx,
      signature: null,
      slot: null,
      // Every chunk is sponsored, so the source wallet pays no network fee (HOO-2614).
      fee: SPONSORED_WALLET_FEE_LAMPORTS,
      initiatedByKeyId: resolved.scope.auth.id,
      custodyProposal: null,
    });

    if (!created) {
      throw internalError("Failed to create payment transfer record");
    }

    const linked = await updateRecipientRows({
      repository: createPostgresPaymentTransferBatchesRepository(txClient),
      recipientsByIndex: params.recipientsByIndex,
      recipientIndexes: chunk.recipientIndexes,
      organizationId: resolved.scope.auth.organizationId,
      projectId: resolved.projectId,
      transferId: created.id,
      status: "processing",
      error: null,
      // A recipient another writer failed or claimed first rolls the chunk
      // back before it is sent; its signature is discarded.
      requireUnsentFor: { attemptId: params.attemptId },
    });

    return { created, linked };
  });
  applyRecipientRowUpdates(params.recipientsByIndex, linkedTransfer.linked);
  const transfer = linkedTransfer.created;

  const failChunk = (cause: unknown, db: DatabaseClient = getDb(c.env)) =>
    createPostgresPaymentTransferBatchesRepository(db).settleTransferBatch({
      transferId: transfer.id,
      organizationId: resolved.scope.auth.organizationId,
      projectId: resolved.projectId,
      transferStatus: "failed",
      error: cause instanceof Error ? cause.message : String(cause),
      slot: null,
      updatedAt: new Date().toISOString(),
    });

  const auditService = new AuditService(getDb(c.env));
  let auditIntent: AuditIntent;
  try {
    auditIntent = await auditService.beginCritical(
      c,
      {
        action: "transfer",
        resourceType: "payment_transfer",
        resourceId: transfer.id,
        metadata: {
          batchId: firstRecipient.batch_id,
          custodyWalletId: resolved.sourceWallet.id,
          walletId: resolved.sourceWallet.walletId,
          sourceAddress: resolved.sourceAddress,
          // Named tokenMint: a bare "token" key is scrubbed as a credential.
          tokenMint: resolved.tokenContext.token,
          amount: chunk.amount,
          recipients: recipientRows.map((row) => ({
            recipientId: row.id,
            counterpartyId: row.counterparty_id,
            counterpartyAccountId: row.counterparty_account_id,
            destination: row.destination_address,
            amount: row.amount,
          })),
        },
      },
      { intentId: transferBatchChunkAuditIntentId(transfer.id) }
    );
  } catch (error) {
    // Nothing was sent: failing the chunk settles its recipients failed, so
    // the ledger refusal can't leave an unaudited transfer to land or replay.
    await failChunk(error);
    return;
  }
  // The failed settle and its audit outcome commit together, and only the
  // writer that settled the chunk closes its intent: a lost race means the
  // pending-transfers job already closed it from the chain verdict. A ledger
  // failure rolls the settle back, leaving the chunk for that job to settle.
  const failAuditedChunk = (cause: unknown) =>
    auditService.logWithin(c, async (tx) => {
      const settled = await failChunk(cause, tx);
      const outcome = criticalOutcomeEntry(auditIntent, {
        status: "failure",
        metadata: { error: cause instanceof Error ? cause.message : String(cause) },
      });
      return { entry: settled ? outcome : null, result: settled };
    });

  // A v1 chunk whose measuring simulation succeeded was simulated at build: no second RPC.
  if (!chunk.simulated)
    try {
      const simulated = await simulateTransaction(resolved.rpc, txBytes);
      if (!simulated.success) {
        const shortfall = simulatedInsufficientFundsError(
          simulated.error,
          chunk.message.instructions
        );
        if (shortfall) throw shortfall;
        throw transactionFailed(
          `Batch transfer preflight failed: ${simulated.error ?? "unknown simulation error"}`,
          { logs: simulated.logs }
        );
      }
    } catch (error) {
      await failAuditedChunk(error);
      return;
    }

  const submissionStore = createTransferSignedSubmissionStore(getPaymentsRepository(c), transfer);
  try {
    await submitSponsoredTransaction({
      feePayment: params.feePayment,
      rpc: resolved.rpc,
      transaction: txBytes,
      lastValidBlockHeight: params.lastValidBlockHeight,
      store: submissionStore,
    });
  } catch (error) {
    const submitted = await submissionStore.submittedRow();
    if (submitted && !isDefiniteSubmissionError(error)) {
      logEvent("warn", {
        event: "sdp_api_payment_submission_unresolved",
        flow: "batch",
        reason: "broadcast_error",
        organization_id: transfer.organization_id,
        project_id: transfer.project_id,
        batch_id: firstRecipient.batch_id,
        transfer_id: transfer.id,
        transfer_type: transfer.type,
        signature: submitted.signature,
        recipient_indexes: chunk.recipientIndexes,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    // A source wallet short of funds fails the chunk with the reason the
    // caller can act on, not the sponsor's raw refusal (HOO-2621).
    await failAuditedChunk(
      callerInsufficientFundsError(error, chunk.message.instructions) ?? error
    );
    return;
  }
}

import { createHash } from "node:crypto";
import {
  AsyncCreateNotSentError,
  type AsyncTransaction,
  CustodyApprovalExpiredError,
  ProviderCallError,
} from "@sdp/custody/outcome";
import type { CustodyProvider } from "@sdp/types/custody";
import {
  type CustodyAsyncTransactionBinding,
  isCancellableCustodyAsyncTransaction,
  isOpenCustodyAsyncTransaction,
} from "@sdp/types/custody-async-transactions";
import type { MovementId } from "@sdp/types/movements";
import { isStoredDeadlineReached } from "@sdp/types/timestamps";
import {
  type Address,
  type AddressesByLookupTableAddress,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Transaction,
} from "@solana/kit";
import type { DatabaseExecutor } from "@/db/client";
import type {
  CustodyAsyncTransactionRow,
  CustodyAsyncTransactionsRepository,
} from "@/db/repositories/custody-async-transactions.repository";
import { conflict, internalError } from "@/lib/errors";
import { currentMoneyPrincipal } from "@/lib/money-principal";
import { getLogger } from "@/runtime/logger";

// A claim covers read-only provider preflight. No provider mutation is possible until dispatch.
const PREFLIGHT_LEASE_MS = 60_000;

function preflightExpired(row: CustodyAsyncTransactionRow): boolean {
  return Date.now() >= row.updated_at.getTime() + PREFLIGHT_LEASE_MS;
}

/** The custody waist refused before the create could reach a provider. */
export class AsyncTransactionNotSentError extends AsyncCreateNotSentError {
  constructor(cause: unknown) {
    super(cause);
    this.name = "AsyncTransactionNotSentError";
  }
}

/** A provider capability; callers receive neither credentials nor signed transaction bytes. */
export interface CustodyAsyncTransactionHandle {
  readonly provider: CustodyProvider;
  readonly scope: Readonly<{ organizationId: string; projectId: string; custodyWalletId: string }>;
  readonly movement: MovementId;
  readonly address: Address;
  prepare(): Promise<CustodyAsyncTransactionBinding>;
  create(
    binding: CustodyAsyncTransactionBinding,
    externalId: string,
    transaction: Transaction,
    approvalDeadline: Date,
    /** Called immediately before a provider mutation, after all network preflight. */
    beforeDispatch: () => Promise<void>
  ): Promise<AsyncTransaction>;
  read(
    binding: CustodyAsyncTransactionBinding,
    externalId: string,
    expected: { providerId: string | null; unsignedTransaction: string }
  ): Promise<AsyncTransaction | null>;
  cancel(binding: CustodyAsyncTransactionBinding, providerId: string): Promise<boolean>;
}

/** The input blockhash and empty signature slots are transport details, not another economic request. */
export function asyncTransactionFingerprint(transaction: Transaction): string {
  const compiled = getCompiledTransactionMessageDecoder().decode(
    Uint8Array.from(transaction.messageBytes)
  );
  return createHash("sha256")
    .update(JSON.stringify({ ...compiled, lifetimeToken: null }))
    .digest("hex");
}

function decode(row: CustodyAsyncTransactionRow): Transaction {
  return getTransactionDecoder().decode(getBase64Encoder().encode(row.unsigned_transaction));
}

/**
 * Reserve and claim before the only create. Unknown results are read by the permanent external
 * identity. HTTP timeout, local blockhash expiry, and a new worker never authorize another create.
 */
export async function advanceAsyncCustodyTransaction(input: {
  repository: CustodyAsyncTransactionsRepository;
  handle: CustodyAsyncTransactionHandle;
  externalId: string;
  transaction: Transaction;
  approvalDeadline: Date;
  /** Runs inside the dispatch transaction. Never hold the lock over provider calls. */
  authorizeWithin: (tx: DatabaseExecutor) => Promise<void>;
  allowCreate: boolean;
  cancelRequested: boolean;
  /** Lookup-table contents kept beside the row, for verifying the requested message after its tables close. */
  resolvedLookupAccounts: AddressesByLookupTableAddress;
  reserve: ((transaction: DatabaseExecutor, executionId: string) => Promise<void>) | null;
}): Promise<CustodyAsyncTransactionRow> {
  const repo = input.repository;
  if (!repo.matchesScope(input.handle.scope)) throw conflict("Custody execution scope changed");
  let row = await repo.get(input.externalId);
  if (row === null) {
    if (!input.allowCreate) throw conflict("Custody execution was not admitted");
    row = await repo.prepare({
      externalId: input.externalId,
      custodyWalletId: input.handle.scope.custodyWalletId,
      movement: input.handle.movement,
      binding: await input.handle.prepare(),
      unsignedTransaction: getBase64EncodedWireTransaction(input.transaction),
      fingerprint: asyncTransactionFingerprint(input.transaction),
      approvalDeadline: input.approvalDeadline,
      principal: currentMoneyPrincipal(),
      resolvedLookupAccounts: input.resolvedLookupAccounts,
      reserve: input.reserve,
    });
  }
  if (
    row.fingerprint !== asyncTransactionFingerprint(input.transaction) ||
    row.custody_wallet_id !== input.handle.scope.custodyWalletId ||
    row.movement !== input.handle.movement
  )
    throw conflict("Custody execution does not match the prepared action");
  const canCancel = input.cancelRequested && isCancellableCustodyAsyncTransaction(row.status);
  if (row.status === "prepared") {
    if (JSON.stringify(row.principal) !== JSON.stringify(currentMoneyPrincipal()))
      throw conflict("Custody execution requires its original principal");
    if (isStoredDeadlineReached(row.approval_deadline, Date.now())) {
      await repo.refused(row, "approval_expired");
      return requireRow(repo, input.externalId);
    }
    if (!input.allowCreate || canCancel) {
      await repo.refused(row, "not_sent");
      return requireRow(repo, input.externalId);
    }
    const claimed = await repo.claim(row);
    if (claimed !== null)
      return submitClaimedTransaction(repo, input.handle, claimed, input.authorizeWithin);
    row = await requireRow(repo, input.externalId);
  }
  switch (row.status) {
    case "claimed": {
      // A stopped preflight loses its dispatch CAS if recovery closes the claim first.
      const expired = isStoredDeadlineReached(row.approval_deadline, Date.now());
      if (canCancel || expired || preflightExpired(row)) {
        await repo.refused(
          row,
          expired && !input.cancelRequested ? "approval_expired" : "not_sent"
        );
        return requireRow(repo, input.externalId);
      }
      return row;
    }
    case "dispatching":
    case "pending":
    case "executing":
      return observeAsyncTransaction(repo, input.handle, row, input.cancelRequested);
    case "prepared":
    case "completed":
    case "failed":
    case "cancelled":
      return row;
    default: {
      const exhaustive: never = row.status;
      throw new Error(`Unhandled custody execution: ${exhaustive}`);
    }
  }
}

async function submitClaimedTransaction(
  repository: CustodyAsyncTransactionsRepository,
  handle: CustodyAsyncTransactionHandle,
  row: CustodyAsyncTransactionRow,
  authorizeWithin: (tx: DatabaseExecutor) => Promise<void>
) {
  // Only act on the exact version this dispatcher won. An observation or cancellation
  // that wins concurrently must survive even a definitive refusal from this caller.
  let owned = row;
  let observation: AsyncTransaction;
  try {
    observation = await handle.create(
      row.binding,
      row.id,
      decode(row),
      row.approval_deadline,
      async () => {
        const dispatching = await repository.beginCreate(row, async (tx) => {
          await authorizeWithin(tx);
          if (preflightExpired(row)) throw conflict("Custody preflight lease expired");
        });
        if (dispatching === null)
          throw new AsyncTransactionNotSentError(conflict("Custody dispatch claim changed"));
        owned = dispatching;
      }
    );
  } catch (error) {
    if (error instanceof CustodyApprovalExpiredError)
      await repository.refused(owned, "approval_expired");
    // The durable fence also proves failures before lock acquisition or preflight sent nothing.
    // After dispatch, automated recovery requires a definitive provider outcome.
    else if (error instanceof AsyncCreateNotSentError || owned.status === "claimed")
      await repository.refused(owned, "not_sent");
    else if (error instanceof ProviderCallError && error.outcome === "refused")
      await repository.refused(owned, error.kind);
    else throw error;
    return requireRow(repository, row.external_id);
  }
  await repository.observe(owned, observation);
  return requireRow(repository, row.external_id);
}

async function requireRow(repository: CustodyAsyncTransactionsRepository, externalId: string) {
  const row = await repository.get(externalId);
  if (row === null) throw internalError("Custody execution reservation disappeared");
  return row;
}

// Escalate an unknown create after a reconciliation interval. Time alone cannot
// establish nonexecution for a provider-managed durable transaction.
const DISPATCH_REVIEW_GRACE_MS = 5 * 60_000;

export function needsDispatchReview(row: CustodyAsyncTransactionRow): boolean {
  return (
    row.status === "dispatching" &&
    Date.now() >= row.approval_deadline.getTime() + DISPATCH_REVIEW_GRACE_MS
  );
}

async function observeAsyncTransaction(
  repository: CustodyAsyncTransactionsRepository,
  handle: CustodyAsyncTransactionHandle,
  row: CustodyAsyncTransactionRow,
  cancelRequested: boolean
) {
  const observation = await handle.read(row.binding, row.id, {
    providerId: row.provider_transaction_id,
    unsignedTransaction: row.unsigned_transaction,
  });
  if (observation === null) {
    // A missing lookup never establishes that the original POST was refused.
    if (isStoredDeadlineReached(row.approval_deadline, Date.now()))
      getLogger().error({
        event: "sdp_api_custody_async_overdue",
        execution_id: row.id,
        provider: handle.provider,
        status: row.status,
        provider_missing: true,
        investigation_required: needsDispatchReview(row),
      });
    return row;
  }
  await repository.observe(row, observation);
  const current = await requireRow(repository, row.external_id);
  const expired = isStoredDeadlineReached(current.approval_deadline, Date.now());
  if (isOpenCustodyAsyncTransaction(current.status) && expired)
    getLogger().warn({
      event: "sdp_api_custody_async_overdue",
      execution_id: row.id,
      provider: handle.provider,
      status: current.status,
      provider_missing: false,
    });
  if (
    (cancelRequested || expired) &&
    isCancellableCustodyAsyncTransaction(current.status) &&
    observation.phase === "pending"
  ) {
    const claimed = await repository.claimCancellation(current);
    if (claimed !== null) {
      try {
        const accepted = await handle.cancel(claimed.binding, observation.providerId);
        await repository.recordCancellation(claimed, accepted ? "acknowledged" : "declined");
      } catch (cause) {
        await repository.recordCancellation(claimed, "ambiguous");
        getLogger().warn({
          event: "sdp_api_custody_async_cancellation_unknown",
          execution_id: current.id,
          error_name: cause instanceof Error ? cause.name : "UnknownError",
        });
      }
    }
    return requireRow(repository, row.external_id);
  }
  return current;
}

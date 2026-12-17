import type { AsyncTransaction } from "@sdp/custody/outcome";
import { currentClusterScope } from "@sdp/rpc/scope";
import { SDP_ENVIRONMENTS } from "@sdp/types/api-keys";
import {
  CUSTODY_ASYNC_CANCELLATION_RETRYABLE_STATUSES,
  CUSTODY_ASYNC_CANCELLATION_STATUSES,
  type CUSTODY_ASYNC_CANCELLATION_TRANSITIONS,
  CUSTODY_ASYNC_CREATE_REFUSABLE_STATUSES,
  CUSTODY_ASYNC_DISPATCH_TARGET,
  CUSTODY_ASYNC_TRANSACTION_STATUSES,
  CUSTODY_ASYNC_TRANSACTION_TRANSITIONS,
  type CustodyAsyncTransactionBinding,
  type CustodyAsyncTransactionStatus,
  type CustodyFinalizedContext,
  custodyAsyncTransactionBindingSchema,
  custodyAsyncVerificationSchema,
  custodyFinalizedContextSchema,
} from "@sdp/types/custody-async-transactions";
import {
  CUSTODY_PROPOSAL_CANCELLATION_RETRY_INTERVAL_MS,
  CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT,
} from "@sdp/types/custody-proposals";
import { isMovementId, type MovementId } from "@sdp/types/movements";
import { type AddressesByLookupTableAddress, address } from "@solana/kit";
import { z } from "zod";
import { asTransactionalClient, type DatabaseClient, type DatabaseExecutor } from "@/db/client";
import { conflict, internalError } from "@/lib/errors";
import { type MoneyPrincipal, moneyPrincipalSchema } from "@/lib/money-principal";

const rowSchema = z
  .object({
    id: z.string(),
    organization_id: z.string(),
    project_id: z.string(),
    environment: z.enum(SDP_ENVIRONMENTS),
    custody_wallet_id: z.string(),
    external_id: z.string(),
    movement: z.string().transform((value, context) => {
      if (!isMovementId(value)) {
        context.addIssue({ code: "custom", message: "Unknown custody movement" });
        return z.NEVER;
      }
      return value;
    }),
    binding: custodyAsyncTransactionBindingSchema,
    unsigned_transaction: z.string(),
    fingerprint: z.string(),
    principal: moneyPrincipalSchema.nullable(),
    /** Lookup-table contents persisted at prepare time, for verifying the requested message after its tables close. */
    resolved_lookup_accounts: z.record(
      z.string().transform(address),
      z.array(z.string().transform(address))
    ),
    status: z.enum(CUSTODY_ASYNC_TRANSACTION_STATUSES),
    provider_transaction_id: z.string().nullable(),
    provider_status: z.string().nullable(),
    signature: z.string().nullable(),
    error: z.string().nullable(),
    version: z.number(),
    approval_deadline: z.coerce.date(),
    finalized_context: custodyFinalizedContextSchema.nullable(),
    cancel_state: z.enum(CUSTODY_ASYNC_CANCELLATION_STATUSES),
    cancel_attempt: z.number().int().nonnegative(),
    cancel_requested_at: z.coerce.date().nullable(),
    created_at: z.coerce.date(),
    updated_at: z.coerce.date(),
  })
  .and(custodyAsyncVerificationSchema);
export type CustodyAsyncTransactionRow = z.infer<typeof rowSchema>;

/** One immutable request identity; an unanswered create is recovered by external id, never repeated. */
export class CustodyAsyncTransactionsRepository {
  constructor(
    private readonly db: DatabaseClient,
    private readonly scope: {
      organizationId: string;
      projectId: string;
    }
  ) {}

  matchesScope(scope: { organizationId: string; projectId: string }): boolean {
    return (
      scope.organizationId === this.scope.organizationId && scope.projectId === this.scope.projectId
    );
  }

  private values() {
    return [this.scope.organizationId, this.scope.projectId, currentClusterScope().environment];
  }

  async get(externalId: string): Promise<CustodyAsyncTransactionRow | null> {
    const row = await this.db.queryOne<Record<string, unknown>>(
      `SELECT * FROM custody_async_transactions WHERE organization_id = ? AND project_id = ?
       AND environment = ? AND external_id = ?`,
      [...this.values(), externalId]
    );
    return row === null ? null : rowSchema.parse(row);
  }

  async prepare(input: {
    externalId: string;
    custodyWalletId: string;
    movement: MovementId;
    binding: CustodyAsyncTransactionBinding;
    unsignedTransaction: string;
    fingerprint: string;
    approvalDeadline: Date;
    principal: MoneyPrincipal | null;
    resolvedLookupAccounts: AddressesByLookupTableAddress;
    reserve: ((transaction: DatabaseExecutor, executionId: string) => Promise<void>) | null;
  }): Promise<CustodyAsyncTransactionRow> {
    await this.db.transaction(async (transaction) => {
      const db = asTransactionalClient(transaction);
      // A BYOK execution sends its requests through a Connection: share-lock
      // that row before the ledger row is written, so a deleted organization's
      // secret retirement cannot deactivate the connection under this create.
      // Managed executions use the deployment credential, which no
      // organization's retirement moves.
      if (input.binding.account.mode === "byok") {
        const locked = await db.queryOne<{ one: number }>(
          `SELECT 1 AS one FROM custody_connections
           WHERE id = ? AND organization_id = ? AND project_id = ? AND status = 'active' FOR SHARE`,
          [input.binding.account.connectionId, this.scope.organizationId, this.scope.projectId]
        );
        if (locked === null) throw conflict("Custody Connection is unavailable");
      }
      const executionId = `catx_${crypto.randomUUID()}`;
      const inserted = await db.queryOne<{ id: string }>(
        `INSERT INTO custody_async_transactions
       (id, organization_id, project_id, environment, external_id, custody_wallet_id,
        movement, binding, unsigned_transaction, fingerprint, approval_deadline, principal,
        resolved_lookup_accounts, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?::timestamptz, ?::jsonb, ?::jsonb, 'prepared')
       ON CONFLICT (organization_id, project_id, environment, external_id) DO NOTHING RETURNING id`,
        [
          executionId,
          ...this.values(),
          input.externalId,
          input.custodyWalletId,
          input.movement,
          JSON.stringify(input.binding),
          input.unsignedTransaction,
          input.fingerprint,
          input.approvalDeadline.toISOString(),
          JSON.stringify(input.principal),
          JSON.stringify(input.resolvedLookupAccounts),
        ]
      );
      if (inserted !== null && input.reserve !== null)
        await input.reserve(transaction, executionId);
    });
    const row = await this.get(input.externalId);
    if (row === null) throw internalError("Program-call reservation disappeared");
    if (
      row.fingerprint !== input.fingerprint ||
      row.custody_wallet_id !== input.custodyWalletId ||
      row.movement !== input.movement
    )
      throw conflict("The provider execution identity already names another transaction");
    return row;
  }

  /** Only the winner receives the version it can use to enter provider dispatch. */
  async claim(row: CustodyAsyncTransactionRow): Promise<CustodyAsyncTransactionRow | null> {
    return this.advanceDispatch(row, "prepared");
  }

  /** Commit immediately before the provider POST. A lost claim can never send. */
  async beginCreate(
    row: CustodyAsyncTransactionRow,
    authorizeWithin: (tx: DatabaseExecutor) => Promise<void>
  ): Promise<CustodyAsyncTransactionRow | null> {
    return this.db.transaction(async (tx) => {
      await authorizeWithin(tx);
      return this.advanceDispatch(row, "claimed", tx);
    });
  }

  private async advanceDispatch(
    row: CustodyAsyncTransactionRow,
    from: keyof typeof CUSTODY_ASYNC_DISPATCH_TARGET,
    tx: DatabaseExecutor = this.db
  ): Promise<CustodyAsyncTransactionRow | null> {
    const changed = await tx.queryOne<Record<string, unknown>>(
      `UPDATE custody_async_transactions SET status = ?, version = version + 1, updated_at = now()
       WHERE organization_id = ? AND project_id = ? AND environment = ?
       AND external_id = ? AND version = ? AND status = ? RETURNING *`,
      [CUSTODY_ASYNC_DISPATCH_TARGET[from], ...this.values(), row.external_id, row.version, from]
    );
    return changed === null ? null : rowSchema.parse(changed);
  }

  async observe(row: CustodyAsyncTransactionRow, observation: AsyncTransaction): Promise<void> {
    if (
      row.provider_transaction_id !== null &&
      row.provider_transaction_id !== observation.providerId
    )
      throw conflict("Provider execution identity changed");
    // Before dispatch, only the local owner can establish a refusal.
    if (Object.hasOwn(CUSTODY_ASYNC_DISPATCH_TARGET, row.status)) return;
    const targets: readonly CustodyAsyncTransactionStatus[] =
      CUSTODY_ASYNC_TRANSACTION_TRANSITIONS[row.status];
    if (!targets.includes(observation.phase)) return;
    await this.db.execute(
      `UPDATE custody_async_transactions SET status = ?, provider_transaction_id = ?,
       provider_status = ?, signature = ?, error = ?,
       version = version + 1, updated_at = now()
       WHERE organization_id = ? AND project_id = ? AND environment = ? AND external_id = ?
       AND version = ? AND status = ?`,
      [
        observation.phase,
        observation.providerId,
        observation.providerStatus,
        observation.phase === "completed" || observation.phase === "failed"
          ? (observation.signature ?? null)
          : null,
        observation.phase === "failed" ? observation.reason : null,
        ...this.values(),
        row.external_id,
        row.version,
        row.status,
      ]
    );
  }

  async claimCancellation(
    row: CustodyAsyncTransactionRow
  ): Promise<CustodyAsyncTransactionRow | null> {
    const claimed = await this.db.queryOne<Record<string, unknown>>(
      `UPDATE custody_async_transactions SET cancel_state = 'requested', cancel_requested_at = now(),
         cancel_attempt = cancel_attempt + 1, version = version + 1, updated_at = now()
       WHERE organization_id = ? AND project_id = ? AND environment = ? AND external_id = ?
         AND status = 'pending' AND version = ? AND cancel_attempt < ?
         AND (cancel_state = 'not_requested' OR
           (cancel_state = ANY(?::text[]) AND cancel_requested_at <= now() - (? * interval '1 millisecond')))
       RETURNING *`,
      [
        ...this.values(),
        row.external_id,
        row.version,
        CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT,
        CUSTODY_ASYNC_CANCELLATION_RETRYABLE_STATUSES,
        CUSTODY_PROPOSAL_CANCELLATION_RETRY_INTERVAL_MS,
      ]
    );
    return claimed === null ? null : rowSchema.parse(claimed);
  }

  async recordCancellation(
    row: CustodyAsyncTransactionRow,
    outcome: Exclude<(typeof CUSTODY_ASYNC_CANCELLATION_TRANSITIONS.requested)[number], "requested">
  ): Promise<void> {
    await this.db.execute(
      `UPDATE custody_async_transactions SET cancel_state = ?, version = version + 1, updated_at = now()
       WHERE organization_id = ? AND project_id = ? AND environment = ? AND external_id = ?
         AND cancel_state = 'requested' AND cancel_attempt = ?`,
      [outcome, ...this.values(), row.external_id, row.cancel_attempt]
    );
  }

  async verified(
    row: CustodyAsyncTransactionRow,
    transaction: string,
    height: string,
    finalizedContext: CustodyFinalizedContext
  ): Promise<CustodyAsyncTransactionRow> {
    await this.db.execute(
      `UPDATE custody_async_transactions SET verification_status = 'verified', verified_transaction = ?, executed_block_height = ?, finalized_context = ?::jsonb,
       version = version + 1, updated_at = now()
       WHERE organization_id = ? AND project_id = ? AND environment = ? AND external_id = ?
       AND status = 'completed' AND (verification_status = 'unverified' OR
         (verification_status = 'verified' AND verified_transaction = ? AND executed_block_height = ?
          AND (finalized_context IS NULL OR (
            finalized_context ->> 'slot' = ? AND
            (finalized_context ->> 'blockTime' IS NULL OR finalized_context ->> 'blockTime' = ?)
            AND (NULLIF(finalized_context -> 'logs', '[]'::jsonb) IS NULL OR finalized_context -> 'logs' = ?::jsonb)
            AND ((finalized_context ->> 'corroborated' IS NULL AND ?::boolean)
              OR (finalized_context ->> 'blockTime' IS NULL AND ?::text IS NOT NULL)
              OR (NULLIF(finalized_context -> 'logs', '[]'::jsonb) IS NULL AND NULLIF(?::jsonb, '[]'::jsonb) IS NOT NULL))))))`,
      [
        transaction,
        height,
        JSON.stringify(finalizedContext),
        ...this.values(),
        row.external_id,
        transaction,
        height,
        finalizedContext.slot,
        finalizedContext.blockTime,
        JSON.stringify(finalizedContext.logs) ?? null,
        finalizedContext.corroborated === true,
        finalizedContext.blockTime,
        JSON.stringify(finalizedContext.logs) ?? null,
      ]
    );
    return this.require(row.external_id);
  }

  async verificationFailed(row: CustodyAsyncTransactionRow): Promise<CustodyAsyncTransactionRow> {
    await this.db.execute(
      `UPDATE custody_async_transactions SET verification_status = 'failed',
      error = 'The finalized transaction failed on chain', version = version + 1, updated_at = now()
      WHERE organization_id = ? AND project_id = ? AND environment = ? AND external_id = ?
      AND status = 'completed' AND verification_status = 'unverified'`,
      [...this.values(), row.external_id]
    );
    return this.require(row.external_id);
  }

  async verificationRefused(
    row: CustodyAsyncTransactionRow,
    error: string
  ): Promise<CustodyAsyncTransactionRow> {
    await this.db.execute(
      `UPDATE custody_async_transactions SET verification_status = 'refused',
      error = ?, version = version + 1, updated_at = now()
      WHERE organization_id = ? AND project_id = ? AND environment = ? AND external_id = ?
      AND status = 'completed' AND verification_status = 'unverified'`,
      [error, ...this.values(), row.external_id]
    );
    return this.require(row.external_id);
  }

  private async require(externalId: string): Promise<CustodyAsyncTransactionRow> {
    const row = await this.get(externalId);
    if (row === null) throw internalError("Custody execution reservation disappeared");
    return row;
  }

  /** Compare-and-set a reviewed outcome inside the operation's system audit transaction. */
  async resolveDispute(
    row: CustodyAsyncTransactionRow,
    receipt: {
      wire: string;
      blockHeight: string;
      context: CustodyFinalizedContext;
    } | null
  ): Promise<void> {
    const changed = await this.db.execute(
      `UPDATE custody_async_transactions SET verification_status = ?, error = ?,
        verified_transaction = ?, executed_block_height = ?, finalized_context = ?::jsonb,
        version = version + 1, updated_at = now()
        WHERE organization_id = ? AND project_id = ? AND environment = ?
          AND id = ? AND external_id = ? AND version = ? AND signature = ?
          AND status = 'completed' AND verification_status = 'refused'`,
      [
        receipt === null ? "failed" : "verified",
        receipt === null ? "operator_confirmed_no_effect" : null,
        receipt?.wire ?? null,
        receipt?.blockHeight ?? null,
        JSON.stringify(receipt?.context) ?? null,
        ...this.values(),
        row.id,
        row.external_id,
        row.version,
        row.signature,
      ]
    );
    if (changed !== 1) throw conflict("Custody dispute changed during review");
  }

  async refused(row: CustodyAsyncTransactionRow, error: string): Promise<boolean> {
    if (!CUSTODY_ASYNC_CREATE_REFUSABLE_STATUSES.some((status) => status === row.status))
      return false;
    const changed = await this.db.execute(
      `UPDATE custody_async_transactions SET status = 'failed', error = ?, version = version + 1,
       updated_at = now() WHERE organization_id = ? AND project_id = ? AND environment = ?
       AND external_id = ? AND version = ? AND status = ?`,
      [error, ...this.values(), row.external_id, row.version, row.status]
    );
    return changed === 1;
  }
}

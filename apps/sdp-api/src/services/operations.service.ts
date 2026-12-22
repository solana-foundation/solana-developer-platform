import { MAX_TRANSACTION_SIZE_BYTES } from "@sdp/solana/transaction-message";
import {
  type Operation,
  type OperationIntent,
  type OperationProposalBinding,
  type OperationSource,
  operationIntentSchema,
  operationSchema,
  type SubmitOperation,
  submitOperationSchema,
} from "@sdp/types/operations";
import { isStoredDeadlineReached } from "@sdp/types/timestamps";
import { z } from "zod";
import { type DatabaseExecutor, getDb } from "@/db/client";
import {
  createOperationsRepository,
  type OperationClaim,
  type OperationListFilters,
  type OperationRecord,
  type OperationScope,
  type OperationsRepository,
  type OperationUpdate,
  type PreparedOperationAction,
} from "@/db/repositories/operations.repository";
import { conflict, internalError, notFound, partnerDepositLimitExceeded } from "@/lib/errors";
import { invalidField } from "@/lib/field-errors";
import { decodeKeysetCursor, encodeKeysetCursor } from "@/lib/keyset-cursor";
import { currentMoneyPrincipal } from "@/lib/money-principal";
import type { Env } from "@/types/env";
import {
  evaluatePartnerDepositAdmission,
  partnerDepositAdmission,
} from "./earn/partner-deposit-admission";

export type PreparedOperationResult =
  | { kind: "created"; operation: Operation }
  | { kind: "replayed"; record: OperationRecord };

const requestKeySchema = z.string().trim().min(1).max(256);
/** Base64 of the largest transaction any version SDP builds allows (Kit's v1 limit). */
const MAX_SIGNED_TRANSACTION_BASE64_LENGTH = Math.ceil(MAX_TRANSACTION_SIZE_BYTES / 3) * 4;
const signedAttemptSchema = z.strictObject({
  signedTransaction: z
    .string()
    .min(1)
    .max(MAX_SIGNED_TRANSACTION_BASE64_LENGTH)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  signature: z.string().min(1).max(128),
  lastValidBlockHeight: z.string().regex(/^\d+$/),
});

/** Preparation and submission must retain the principal and exact reviewed action. */
export function assertReviewedOperationAction(
  record: OperationRecord,
  action: { actionId: string; version: number }
): void {
  const principal = currentMoneyPrincipal();
  if (principal === null || JSON.stringify(principal) !== JSON.stringify(record.actionPrincipal))
    throw conflict("Operation requires its authenticated action principal");
  if (record.operation.actionId !== action.actionId || record.operation.version !== action.version)
    throw conflict("Operation action or terms version changed", {
      reason: "stale_operation_action",
    });
}

/**
 * Coordinates durable actions without signing or provider effects. Callers must
 * authorize all stored resources before reaching this service and re-admit the
 * recorded principal at the actual custody/sponsorship boundary.
 */
export class OperationsService {
  constructor(readonly repository: OperationsRepository) {}

  /** Check the configured deposit cap before building with the current principal. */
  async partnerDepositWouldBlock(scope: OperationScope, intent: OperationIntent): Promise<boolean> {
    const admission = partnerDepositAdmission(scope, currentMoneyPrincipal(), intent);
    return (
      admission !== null &&
      evaluatePartnerDepositAdmission(admission, "preparation", (volume) =>
        this.repository.readProjectedPartnerDepositVolume(volume)
      )
    );
  }

  /** Creates the request; a row already holding the key returns without a fingerprint check. */
  async prepare(
    scope: OperationScope,
    input: {
      externalId?: string;
      intent: OperationIntent;
      source: OperationSource;
      requestKey: string;
      fingerprint: string;
      prepared: PreparedOperationAction;
    }
  ): Promise<PreparedOperationResult> {
    const intent = operationIntentSchema.parse(input.intent);
    const requestKey = requestKeySchema.parse(input.requestKey);
    const principal = currentMoneyPrincipal();
    if (principal === null)
      throw internalError("Operation preparation requires an authenticated money principal");
    const admission = partnerDepositAdmission(scope, principal, intent);
    const admit =
      admission === null
        ? undefined
        : async (executor: DatabaseExecutor) => {
            const blocked = await evaluatePartnerDepositAdmission(
              admission,
              "durable_admission",
              (volume) =>
                this.repository.readProjectedPartnerDepositVolume(volume, {
                  executor,
                  recoverReadFailure: admission.limit.mode === "shadow",
                })
            );
            if (blocked) throw partnerDepositLimitExceeded();
          };
    const created = await this.repository.createOrReplay(
      {
        ...scope,
        intent,
        source: input.source,
        principal,
        requestKey,
        externalId: input.externalId,
        fingerprint: input.fingerprint,
        prepared: input.prepared,
      },
      admit
    );
    return created.replayed
      ? { kind: "replayed", record: created.record }
      : { kind: "created", operation: created.record.operation };
  }

  /** Read only; a status poll never starts signing or broadcast. */
  async get(scope: OperationScope, id: string): Promise<Operation> {
    const record = await this.repository.get(scope, id);
    if (record === null) throw notFound("Operation");
    return record.operation;
  }

  /** Wallet feed by default; address-filtered history requires an explicit ownerAddress. */
  async list(
    scope: OperationScope,
    input: OperationListFilters & { limit?: number; cursor?: string }
  ) {
    const limit =
      input.limit === undefined ? 50 : z.number().int().min(1).max(100).parse(input.limit);
    let before: { createdAt: string; id: string } | null = null;
    if (input.cursor !== undefined) {
      const cursor = decodeKeysetCursor(input.cursor);
      if (cursor === null || !z.string().datetime().safeParse(cursor.value).success)
        throw invalidField("cursor", "invalid_value", "Invalid operation cursor");
      before = { createdAt: cursor.value, id: cursor.id };
    }
    const rows = await this.repository.list(scope, { ...input, limit: limit + 1, before });
    const operations = rows.slice(0, limit).map((row) => row.operation);
    const last = operations.at(-1);
    return {
      operations,
      nextCursor:
        rows.length > limit && last !== undefined
          ? encodeKeysetCursor(last.createdAt, last.id)
          : null,
    };
  }

  /** Validate the displayed action before claiming it. A recovery claim cannot create another proposal. */
  async claimSubmission(
    scope: OperationScope,
    id: string,
    body: SubmitOperation
  ): Promise<OperationClaim> {
    const input = submitOperationSchema.parse(body);
    const record = await this.repository.get(scope, id);
    if (record === null) throw notFound("Operation");
    const operation = record.operation;
    assertReviewedOperationAction(record, input);
    const attempt = await this.repository.getAttempt(scope, id);
    const recovering =
      attempt !== null &&
      (attempt.executionRequestedAt !== null || attempt.dispatchStartedAt !== null);
    if (!recovering) {
      // Signed bytes may already have been broadcast independently. Expiry can
      // refuse a new custody proposal, never erase that recoverable submission.
      if (
        input.signedTransaction === undefined &&
        isStoredDeadlineReached(operation.terms.expiresAt, Date.now())
      )
        throw conflict("Operation terms expired; refresh before executing");
      if (
        operation.nextAction?.type === "sign_transaction" &&
        input.signedTransaction === undefined
      )
        throw invalidField(
          "signedTransaction",
          "invalid_value",
          "Sign the prepared transaction before executing this action"
        );
      if (
        input.signedTransaction !== undefined &&
        operation.nextAction?.type !== "sign_transaction"
      )
        throw invalidField(
          "signedTransaction",
          "invalid_value",
          "This action does not accept a caller-signed transaction"
        );
      if (
        operation.nextAction?.type !== "sign_transaction" &&
        operation.nextAction?.type !== "submit"
      )
        throw conflict("Operation is waiting for its advertised next action");
    }
    const cancelledSignedRecovery =
      input.signedTransaction !== undefined &&
      operation.nextAction?.type === "sign_transaction" &&
      operation.cancelRequestedAt !== null;
    return this.repository.claimAction(scope, id, input, 60, cancelledSignedRecovery);
  }

  /** Persist account binding before any provider create; no credentials are accepted. */
  recordProposalBinding(
    scope: OperationScope,
    claim: OperationClaim,
    binding: OperationProposalBinding
  ) {
    return this.repository.recordProposalBinding(scope, claim, binding);
  }

  /** Call only after exact-message and signature verification, before broadcast. */
  recordSignedAttempt(
    scope: OperationScope,
    claim: OperationClaim,
    input: z.infer<typeof signedAttemptSchema>
  ) {
    return this.repository.recordSignedAttempt(scope, claim, signedAttemptSchema.parse(input));
  }

  /** Persist the uncertain-outcome boundary before the first provider create or broadcast. */
  markDispatchStarted(scope: OperationScope, claim: OperationClaim) {
    return this.repository.markDispatchStarted(scope, claim);
  }

  /** Project domain observations without making the operation another settlement ledger. */
  transition(
    scope: OperationScope,
    claim: OperationClaim,
    update: OperationUpdate,
    onTerminalWithin?: (tx: DatabaseExecutor) => Promise<void>
  ) {
    operationSchema.shape.status.parse(update.status);
    return this.repository.transition(scope, claim, update, onTerminalWithin);
  }

  /** Cancel a preparation or request cancellation before dispatch or during custody approval. */
  cancelPreparation(scope: OperationScope, id: string) {
    return this.repository.cancelPreparation(scope, id);
  }
}

/** The API's database-backed operation coordinator; it constructs no external clients. */
export function createOperationsService(env: Env): OperationsService {
  return new OperationsService(createOperationsRepository(getDb(env)));
}

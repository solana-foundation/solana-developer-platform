import { createClusterRpc } from "@sdp/rpc/factory";
import { assertValidAddress } from "@sdp/solana/address";
import {
  COLLECTION_ATTEMPT_STATUSES_BLOCKING_NEW_CYCLE,
  isDirectSubscriptionCollectible,
  type PaymentSubscriptionPauseReason,
  RECURRING_PAYMENT_COLLECTION_CONFIG,
} from "@sdp/types/payments";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import { type Address, assertIsSignature, createNoopSigner, type Signature } from "@solana/kit";
import {
  fetchMaybeSubscriptionDelegation,
  findSubscriptionAuthorityPda,
  findSubscriptionDelegationPda,
  getTransferSubscriptionOverlayInstructionAsync,
  resolveTransferHookAccounts,
} from "@solana/subscriptions";
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
} from "@solana-program/token-2022";
import { type DatabaseClient, getDb } from "@/db/client";
import type {
  PaymentSubscriptionCollectionAttemptRow,
  PaymentSubscriptionPlanRow,
  PaymentSubscriptionRow,
  PaymentSubscriptionsRepository,
  UpdatePaymentSubscriptionCollectionAttemptInput,
  UpdatePaymentSubscriptionInput,
} from "@/db/repositories/payment-subscriptions.repository";
import { createPostgresPaymentSubscriptionsRepository } from "@/db/repositories/payment-subscriptions.repository.postgres";
import { AppError, conflict, internalError } from "@/lib/errors";
import { MoneyMovementRefusedError } from "@/lib/money-admission";
import { logEvent } from "@/runtime/money-path-events";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import { isCustodySigningDeadline } from "@/services/custody/signing/signing-timeout";
import {
  confirmSubscriptionSignature,
  derivePlanAddresses,
  readSavedSend,
  resolvePlanRuntime,
  sendCustodySignedSubscriptionInstructions,
} from "@/services/payments/recurring-payments/shared";
import {
  resolveProjectSponsorshipScope,
  resolveSponsoredFeePayer,
} from "@/services/sponsorship.service";
import { isDefiniteSubmissionError } from "@/services/sponsorship-submission";
import type { CustodyWallet } from "@/services/stores/custody-config.store";
import type { Env } from "@/types/env";
import { tenantOf } from "./authorization";
import { readChargedSubscriptionPeriod } from "./charged-period";

export type DirectCollectionOutcome =
  /** One period's amount was pulled into the plan's destination. */
  | "collected"
  /** The chain says this period was already pulled: the next due time moved on. */
  | "already_collected"
  /** Money admission refused it: the period is skipped, never caught up. */
  | "skipped"
  /** The subscription ends before this period starts: the reconciler records the end. */
  | "ended"
  /** The pull failed; the period is retried, and the subscription pauses after too many. */
  | "failed";

export interface DirectCollectionResult {
  outcome: DirectCollectionOutcome;
  subscription: PaymentSubscriptionRow;
  attempt: PaymentSubscriptionCollectionAttemptRow | null;
}

/** A new direct collection attempt's id. */
function newDirectCollectionAttemptId(): string {
  return `psca_${crypto.randomUUID()}`;
}

/** The repository calls a direct collection makes. */
export type DirectCollectionRepository = Pick<
  PaymentSubscriptionsRepository,
  | "getCollectionAttemptByDue"
  | "createCollectionAttempt"
  | "updateCollectionAttempt"
  | "recordDirectCollectionSend"
  | "isDirectPlanDestinationLive"
  | "adoptCollectionAttemptIdempotencyKey"
  | "updateSubscription"
>;

/** Runs `work` in one database transaction, with the repository bound to it. */
export type DirectCollectionTransaction = <T>(
  work: (repo: DirectCollectionRepository) => Promise<T>
) => Promise<T>;

/**
 * The transaction runner for a direct collection's settling writes on `db`.
 *
 * @param db - The database client the collection writes through.
 */
export function directCollectionTransaction(db: DatabaseClient): DirectCollectionTransaction {
  return (work) => db.transaction((tx) => work(createPostgresPaymentSubscriptionsRepository(tx)));
}

const PERIOD_UNITS = 3600n;

/**
 * An attempt still in flight this long after its last write belongs to a run that died: past
 * the custody signing bound and any send's blockhash, as a recurring payment's recovery waits.
 */
const STALE_ATTEMPT_AFTER_MS = RECURRING_PAYMENT_COLLECTION_CONFIG.staleAfterMs;

/**
 * The chain's current period for a delegation: periods are anchored on the delegation's period
 * start and run back to back, so one that went uncollected is gone, not owed (the program pulls at
 * most one period's amount, in the period it is in).
 */
export function currentChainPeriod(input: {
  periodStartTs: bigint;
  periodHours: number;
  nowSeconds: bigint;
}): { startTs: bigint; endTs: bigint; isAnchorPeriod: boolean } {
  const length = BigInt(input.periodHours) * PERIOD_UNITS;
  const elapsed =
    input.nowSeconds > input.periodStartTs ? input.nowSeconds - input.periodStartTs : 0n;
  const index = elapsed / length;
  const startTs = input.periodStartTs + index * length;
  return { startTs, endTs: startTs + length, isAnchorPeriod: index === 0n };
}

const iso = (seconds: bigint) => new Date(Number(seconds) * 1000).toISOString();

/**
 * Collects one period of a direct subscription (PRO-2493). The plan's collector custody wallet
 * signs the program's pull through the signing waist as `subscriptions.collect`; the program caps
 * it at the plan amount and sends it only to the plan's destination. The attempt row is written
 * before anything is signed and carries the send's signature and blockhash expiry before it leaves.
 *
 * An attempt that still holds the subscription's due period is resolved first, from the chain,
 * instead of signing again: a run that died, or a confirmed pull whose due time never moved on.
 * The attempt is `sent` from the moment its signed pull is saved; one whose outcome is unknown
 * stays `sent` for that recovery. Only a pull known to have failed, or never sent, counts as a
 * failed period.
 *
 * @param input.admitStart - Money admission for this collection, run before the signer is asked.
 * @returns What happened, with the subscription and its attempt as written.
 * @throws AppError `CONFLICT` while a collection for the period is in flight or unconfirmed.
 */
export async function collectDirectSubscription(input: {
  env: Env;
  repo: DirectCollectionRepository;
  inTransaction: DirectCollectionTransaction;
  subscription: PaymentSubscriptionRow;
  plan: PaymentSubscriptionPlanRow;
  pullerWallet: CustodyWallet;
  trigger: "manual" | "automated";
  initiatedByKeyId: string | null;
  idempotencyKey: string | null;
  admitStart: () => Promise<void>;
}): Promise<DirectCollectionResult> {
  const { env, repo, inTransaction, plan, pullerWallet } = input;
  let subscription = input.subscription;
  if (!isDirectSubscriptionCollectible(subscription.status)) {
    throw conflict("Only an active or canceling subscription can be collected");
  }
  if (plan.status !== "active" || plan.destination_address === null) {
    throw conflict("The subscription's plan must be active");
  }
  if (plan.puller_custody_wallet_id !== pullerWallet.id) {
    throw conflict("The collecting wallet is not the plan's collector");
  }
  const rpc = createClusterRpc();
  const recovered = await recoverHeldDirectCollection({
    repo,
    inTransaction,
    rpc,
    subscription,
    plan,
    idempotencyKey: input.idempotencyKey,
  });
  if (recovered !== null) {
    return recovered;
  }

  const { planPda } = await derivePlanAddresses(plan);
  const subscriber = assertValidAddress(subscription.subscriber_address, "subscriberAddress");
  const destination = assertValidAddress(plan.destination_address, "destinationAddress");
  const [subscriptionPda] = await findSubscriptionDelegationPda({ planPda, subscriber });
  const delegation = await fetchMaybeSubscriptionDelegation(rpc, subscriptionPda, {
    commitment: "confirmed",
  });
  const nowSeconds = BigInt(Math.floor(Date.now() / 1000));
  if (!delegation.exists) {
    return { outcome: "ended", subscription, attempt: null };
  }
  const { amountBaseUnits, mint, tokenProgram } = await resolvePlanRuntime(plan);
  const period = currentChainPeriod({
    periodStartTs: delegation.data.currentPeriodStartTs,
    periodHours: plan.period_hours,
    nowSeconds,
  });
  const { expiresAtTs, amountPulledInPeriod } = delegation.data;
  if (expiresAtTs !== 0n && expiresAtTs <= period.startTs) {
    return { outcome: "ended", subscription, attempt: null };
  }
  const dueAt = iso(period.startTs);
  const advance = { currentPeriodStartAt: dueAt, nextCollectionDueAt: iso(period.endTs) };
  if (period.isAnchorPeriod && amountPulledInPeriod >= amountBaseUnits) {
    if (input.idempotencyKey === null) {
      subscription = await moveDue(repo, subscription, advance);
      return { outcome: "already_collected", subscription, attempt: null };
    }
    return recordAlreadyCollected({ ...input, subscription, dueAt, advance });
  }

  if (!(await repo.isDirectPlanDestinationLive(planKeyOf(plan)))) {
    await pauseForUnavailableDestination(repo, subscription);
    throw destinationUnavailable();
  }

  subscription = await alignDuePeriod(repo, subscription, dueAt);
  const now = new Date().toISOString();
  const attempt = await repo.createCollectionAttempt({
    id: newDirectCollectionAttemptId(),
    ...tenantOf(subscription),
    subscriptionId: subscription.id,
    transferId: null,
    token: plan.token,
    amount: plan.amount,
    dueAt,
    attemptedAt: now,
    status: "processing",
    signature: null,
    error: null,
    metadata: { source: input.trigger, direct: true, initiatedByKeyId: input.initiatedByKeyId },
    createdAt: now,
    updatedAt: now,
    idempotencyKey: input.idempotencyKey,
  });
  if (!attempt) {
    throw conflict("A collection for this period is already in flight");
  }
  const attemptKey = { attemptId: attempt.id, ...tenantOf(subscription) };

  try {
    await input.admitStart();
  } catch (error) {
    if (!(error instanceof MoneyMovementRefusedError)) throw error;
    // A refused period is skipped, not retried, and never caught up.
    const skipped = await settle(inTransaction, {
      attempt: {
        ...attemptKey,
        status: "skipped",
        error: error.message,
        updatedAt: new Date().toISOString(),
      },
      subscription: advanceInput(subscription, advance),
    });
    return { outcome: "skipped", ...skipped };
  }

  // The send this run saved, until a definite refusal clears it: while one is saved, a failure
  // may hide a pull that landed.
  const saved: { send: Signature | null } = { send: null };
  try {
    // The send helper checks this signer is the collector's address.
    const signer = await new CustodyRuntimeTargets(getDb(env), env).signer<"subscriptions">(
      { ...tenantOf(subscription), custodyWalletId: pullerWallet.id },
      "subscriptions.collect"
    );
    const [[receiverAta], [sourceAta], [authority]] = await Promise.all([
      findAssociatedTokenPda({ owner: destination, mint, tokenProgram }),
      findAssociatedTokenPda({ owner: subscriber, mint, tokenProgram }),
      findSubscriptionAuthorityPda({ user: subscriber, tokenMint: mint }),
    ]);
    const transferHookAccounts = await resolveTransferHookAccounts(rpc, {
      amount: amountBaseUnits,
      authority,
      destination: receiverAta,
      mint,
      source: sourceAta,
      tokenProgram,
    });
    const feePayer = await resolveSponsoredFeePayer(
      env,
      await resolveProjectSponsorshipScope(env, {
        ...tenantOf(subscription),
        actor: { type: "wallet", id: pullerWallet.walletId },
      })
    );
    const signature = await sendCustodySignedSubscriptionInstructions<"subscriptions">({
      env,
      movement: "subscriptions.collect",
      ...tenantOf(subscription),
      sourceWallet: pullerWallet,
      sourceSigner: signer,
      feePayer,
      instructions: [
        getCreateAssociatedTokenIdempotentInstruction({
          payer: createNoopSigner(feePayer),
          ata: receiverAta,
          owner: destination,
          mint,
          tokenProgram,
        }),
        await getTransferSubscriptionOverlayInstructionAsync({
          amount: amountBaseUnits,
          caller: signer,
          delegator: subscriber,
          planPda,
          receiverAta,
          subscriptionPda,
          tokenMint: mint,
          tokenProgram,
          transferHookAccounts,
        }),
      ],
      submissionStore: {
        persistSigned: async ({ signature: sent, lastValidBlockHeight }) => {
          // The last check before the pull leaves: a cancel or archive that landed while the
          // custody provider signed stops it here, since the delegation on chain still allows it.
          const written = await repo.recordDirectCollectionSend({
            ...attemptKey,
            subscriptionId: subscription.id,
            signature: sent,
            lastValidBlockHeight,
            updatedAt: new Date().toISOString(),
          });
          if (!written) {
            throw conflict(
              "The subscription, its plan or its destination changed while the collection was signed; nothing was sent"
            );
          }
          saved.send = sent;
        },
        markStarted: async () => {},
        hasStarted: async () => false,
        clearSigned: async () => {
          // The RPC refused the send before broadcasting it: back to `processing`, never sent.
          const cleared = await repo.updateCollectionAttempt({
            ...attemptKey,
            status: "processing",
            expectedStatus: "sent",
            signature: null,
            lastValidBlockHeight: null,
            updatedAt: new Date().toISOString(),
          });
          if (!cleared) throw conflict("The collection attempt changed concurrently");
          saved.send = null;
        },
      },
    });
    await confirmSubscriptionSignature(signature, "The collection failed on chain");
    // The program picks the period when the pull executes: one built just before a rollover
    // charges the next period, so the attempt and the due time follow the chain's event. With no
    // readable event this throws, and the attempt stays open for recovery.
    const charged = await readChargedPeriod(rpc, { signature, subscriptionPda, attempt });
    const collected = await settle(
      inTransaction,
      confirmedWrites({ attemptKey, subscription, plan, signature, charged })
    );
    return { outcome: "collected", ...collected };
  } catch (error) {
    if (saved.send !== null && !isDefiniteSubmissionError(error)) {
      // The pull may have landed: a confirmation timeout, an unanswered broadcast, or a write
      // after it. The attempt stays open with its signature, and recovery reads the outcome.
      logEvent("warn", {
        event: "sdp_api_direct_subscription_collection_unresolved",
        organization_id: subscription.organization_id,
        project_id: subscription.project_id,
        subscription_id: subscription.id,
        attempt_id: attempt.id,
        signature: saved.send,
        reason: error instanceof Error ? error.name : "unknown",
      });
      throw conflict("The collection was sent and is not confirmed yet; it is resolved from chain");
    }
    const failed = await settle(inTransaction, {
      attempt: {
        ...attemptKey,
        status: "failed",
        error: failureMessage(error),
        updatedAt: new Date().toISOString(),
      },
      subscription: failureInput(subscription, error),
    });
    return { outcome: "failed", ...failed };
  }
}

/**
 * Resolves, from the chain, the attempt that still holds the subscription's due period, or answers
 * null when none does. It signs nothing, so it needs no usable collector: the collect job runs it
 * for a subscription whose collector it can no longer resolve, so a pull sent before that is still
 * recorded. A keyed request adopts the attempt's key first, so its retry is answered from the
 * attempt; an attempt another key answers for is refused as in flight.
 *
 * @throws AppError `CONFLICT` while the attempt is in flight, unconfirmed, or another key's.
 */
export async function recoverHeldDirectCollection(input: {
  repo: DirectCollectionRepository;
  inTransaction: DirectCollectionTransaction;
  rpc: ReturnType<typeof createClusterRpc>;
  subscription: PaymentSubscriptionRow;
  plan: PaymentSubscriptionPlanRow;
  idempotencyKey: string | null;
}): Promise<DirectCollectionResult | null> {
  const { repo, subscription } = input;
  if (subscription.next_collection_due_at === null) return null;
  const held = await repo.getCollectionAttemptByDue({
    ...tenantOf(subscription),
    subscriptionId: subscription.id,
    dueAt: subscription.next_collection_due_at,
    statuses: COLLECTION_ATTEMPT_STATUSES_BLOCKING_NEW_CYCLE,
  });
  if (held === null) return null;
  if (input.idempotencyKey !== null) {
    const adopted = await repo.adoptCollectionAttemptIdempotencyKey({
      attemptId: held.id,
      organizationId: held.organization_id,
      projectId: held.project_id,
      idempotencyKey: input.idempotencyKey,
    });
    if (!adopted) {
      throw conflict("A collection for this period is already in flight");
    }
  }
  return recoverHeldAttempt({ ...input, attempt: held });
}

/**
 * Resolves the attempt holding a subscription's due period instead of signing again. A confirmed
 * one moves the due time on. An in-flight one is left alone until it is stale; then a `pending` or
 * `processing` one never sent anything and is a failed period, and a `sent` one is read from the
 * chain: landed moves the due time on, failed or expired is a failed period, and a pull that may
 * still land stays open.
 */
async function recoverHeldAttempt(input: {
  repo: DirectCollectionRepository;
  inTransaction: DirectCollectionTransaction;
  rpc: ReturnType<typeof createClusterRpc>;
  subscription: PaymentSubscriptionRow;
  plan: PaymentSubscriptionPlanRow;
  attempt: PaymentSubscriptionCollectionAttemptRow;
}): Promise<DirectCollectionResult> {
  const { repo, inTransaction, subscription, plan, attempt } = input;
  const attemptKey = { attemptId: attempt.id, ...tenantOf(subscription) };
  const dueMs = parseStoredTimestamp(attempt.due_at);
  if (Number.isNaN(dueMs))
    throw internalError("A held collection attempt has an unreadable due time");
  const periodStart = BigInt(Math.floor(dueMs / 1000));
  const advance = {
    currentPeriodStartAt: attempt.due_at,
    nextCollectionDueAt: iso(periodStart + BigInt(plan.period_hours) * PERIOD_UNITS),
  };
  const fail = async (error: Error): Promise<DirectCollectionResult> => {
    const failed = await settle(inTransaction, {
      attempt: {
        ...attemptKey,
        status: "failed",
        error: failureMessage(error),
        updatedAt: new Date().toISOString(),
      },
      subscription: failureInput(subscription, error),
    });
    return { outcome: "failed", ...failed };
  };
  const confirm = async (signature: Signature): Promise<DirectCollectionResult> => {
    // Settled on the period the chain charged, which may be the one after the attempt's. With no
    // readable event, or that period held by another attempt, it stays open and takes its turn.
    try {
      const charged = await readChargedPeriod(input.rpc, {
        signature,
        subscriptionPda: await subscriptionPdaOf(subscription, plan),
        attempt,
      });
      const collected = await settle(
        inTransaction,
        confirmedWrites({ attemptKey, subscription, plan, signature, charged })
      );
      return { outcome: "collected", ...collected };
    } catch (error) {
      await touchOrphanedDirectCollectionSend(repo, attempt);
      throw error;
    }
  };

  switch (attempt.status) {
    case "confirmed":
      return {
        outcome: "collected",
        subscription: await moveDue(repo, subscription, advance),
        attempt,
      };
    case "pending":
    case "processing":
    case "sent":
      break;
    case "failed":
    case "skipped":
      throw internalError("A settled collection attempt cannot hold the due period");
    default: {
      const exhaustive: never = attempt.status;
      throw internalError(`Unknown collection attempt status: ${exhaustive}`);
    }
  }
  // An unreadable updated_at is never stale, as the recovery scan reads it.
  if (!(parseStoredTimestamp(attempt.updated_at) <= Date.now() - STALE_ATTEMPT_AFTER_MS)) {
    throw conflict("A collection for this period is already in flight");
  }
  if (attempt.status !== "sent") {
    // The send is saved, moving the attempt `sent`, before it leaves: this run never sent anything.
    return fail(conflict("The collection was interrupted before it was sent"));
  }
  const signature = sentSignature(attempt);
  // A read with no verdict, or one that failed, stamps the attempt: the recovery queue takes the
  // oldest first, so an attempt left as it was would hold its head.
  const outcome = await readSavedSend(input.rpc, {
    signature,
    lastValidBlockHeight:
      attempt.last_valid_block_height === null ? null : BigInt(attempt.last_valid_block_height),
  }).catch(async (error: unknown) => {
    await touchOrphanedDirectCollectionSend(repo, attempt);
    throw error;
  });
  switch (outcome) {
    case "succeeded":
      return confirm(signature);
    case "pending":
      await touchOrphanedDirectCollectionSend(repo, attempt);
      throw conflict("The collection was sent and is not confirmed yet; it is resolved from chain");
    case "failed":
      return fail(conflict("The collection failed on chain"));
    case "expired":
      return fail(conflict("The collection expired without landing on chain"));
    default: {
      const exhaustive: never = outcome;
      throw internalError(`Unknown collection outcome: ${exhaustive}`);
    }
  }
}

/**
 * Settles, from the chain, a collection send whose attempt no longer holds its subscription's due
 * period (the subscription ended or moved on while the send was unresolved). Only the attempt is
 * written: a landed pull is recorded `confirmed` on the period its transfer event charged, a failed
 * or expired one `failed`, one that never sent `failed`, and nothing reopens or advances the
 * subscription. A pull that may still
 * land, or whose event is not readable yet, stays open.
 *
 * @returns The attempt as written, or as it was while its outcome is unknown.
 */
export async function settleOrphanedDirectCollectionSend(input: {
  repo: Pick<
    PaymentSubscriptionsRepository,
    "updateCollectionAttempt" | "getCollectionAttemptByDue" | "getSubscriptionById" | "getPlanById"
  >;
  rpc: ReturnType<typeof createClusterRpc>;
  attempt: PaymentSubscriptionCollectionAttemptRow;
}): Promise<PaymentSubscriptionCollectionAttemptRow> {
  const { repo, attempt } = input;
  const write = async (
    status: "confirmed" | "failed",
    error: string | null,
    dueAt?: string
  ): Promise<PaymentSubscriptionCollectionAttemptRow> => {
    const written = await repo.updateCollectionAttempt({
      attemptId: attempt.id,
      organizationId: attempt.organization_id,
      projectId: attempt.project_id,
      status,
      error,
      dueAt,
      updatedAt: new Date().toISOString(),
    });
    if (!written) {
      if (dueAt !== undefined) await refuseIfPeriodHeld(repo, attempt, dueAt);
      throw conflict("The collection attempt changed concurrently");
    }
    return written;
  };
  if (attempt.status !== "sent") {
    // The send is saved, moving the attempt `sent`, before it leaves, so a stale attempt that is
    // not `sent` never sent anything: its failure write lost to a cancel or a crash, and nothing
    // else will settle it.
    return write("failed", "The collection was interrupted before it was sent");
  }
  const signature = sentSignature(attempt);
  const outcome = await readSavedSend(input.rpc, {
    signature,
    lastValidBlockHeight:
      attempt.last_valid_block_height === null ? null : BigInt(attempt.last_valid_block_height),
  });
  switch (outcome) {
    case "succeeded": {
      const charged = await readOrphanChargedPeriod(input.rpc, repo, attempt, signature);
      // No readable event yet: its turn is taken, as for a send with no verdict.
      if (charged === null) return touchOrphanedDirectCollectionSend(repo, attempt);
      return write("confirmed", null, iso(charged.startTs));
    }
    case "failed":
      return write("failed", "The collection failed on chain");
    case "expired":
      return write("failed", "The collection expired without landing on chain");
    case "pending":
      // Its turn is taken: stamping it sends it to the back of the orphan queue.
      return touchOrphanedDirectCollectionSend(repo, attempt);
    default: {
      const exhaustive: never = outcome;
      throw internalError(`Unknown collection outcome: ${exhaustive}`);
    }
  }
}

/**
 * Stamps an orphaned send that was read without a verdict, or whose read failed, so the queue
 * (oldest `updated_at` first, stale ones only) rotates past it and later rows get their turn.
 *
 * @returns The attempt as stamped, or as it was when it changed underneath.
 */
export async function touchOrphanedDirectCollectionSend(
  repo: Pick<PaymentSubscriptionsRepository, "updateCollectionAttempt">,
  attempt: PaymentSubscriptionCollectionAttemptRow
): Promise<PaymentSubscriptionCollectionAttemptRow> {
  const touched = await repo.updateCollectionAttempt({
    attemptId: attempt.id,
    organizationId: attempt.organization_id,
    projectId: attempt.project_id,
    expectedStatus: attempt.status,
    updatedAt: new Date().toISOString(),
  });
  return touched ?? attempt;
}

/**
 * The signature a `sent` attempt saved with its move to `sent`.
 *
 * @throws AppError `INTERNAL_ERROR` when it carries none, which `recordDirectCollectionSend` never
 *   writes.
 */
function sentSignature(attempt: PaymentSubscriptionCollectionAttemptRow): Signature {
  if (attempt.signature === null) {
    throw internalError("A sent collection attempt has no saved signature");
  }
  assertIsSignature(attempt.signature);
  return attempt.signature;
}

/**
 * Settles a collection attempt and writes its subscription in one transaction.
 *
 * @throws AppError `CONFLICT` when either compare-and-swap matched nothing; neither is written.
 */
function settle(
  inTransaction: DirectCollectionTransaction,
  writes: {
    attempt: UpdatePaymentSubscriptionCollectionAttemptInput & {
      status: PaymentSubscriptionCollectionAttemptRow["status"];
    };
    subscription: UpdatePaymentSubscriptionInput;
  }
): Promise<{
  attempt: PaymentSubscriptionCollectionAttemptRow;
  subscription: PaymentSubscriptionRow;
}> {
  return inTransaction(async (tx) => {
    const attempt = await tx.updateCollectionAttempt(writes.attempt);
    if (attempt === null) {
      if (writes.attempt.dueAt !== undefined) {
        await refuseIfPeriodHeld(
          tx,
          {
            id: writes.attempt.attemptId,
            organization_id: writes.attempt.organizationId,
            project_id: writes.attempt.projectId,
            subscription_id: writes.subscription.subscriptionId,
          },
          writes.attempt.dueAt
        );
      }
      throw conflict("The collection attempt changed concurrently");
    }
    const subscription = await tx.updateSubscription(writes.subscription);
    if (subscription === null) throw conflict("The subscription changed concurrently");
    return { attempt, subscription };
  });
}

/**
 * Answers a keyed collect whose period the chain shows already pulled with a durable record: a
 * `skipped` attempt carrying the key, marked `alreadyCollected`, written with the due time's move
 * in one transaction. A retry of the request then finds that attempt and answers as this did,
 * instead of collecting the next period once the due time has moved on.
 */
async function recordAlreadyCollected(input: {
  inTransaction: DirectCollectionTransaction;
  subscription: PaymentSubscriptionRow;
  plan: PaymentSubscriptionPlanRow;
  dueAt: string;
  advance: { currentPeriodStartAt: string; nextCollectionDueAt: string };
  trigger: "manual" | "automated";
  initiatedByKeyId: string | null;
  idempotencyKey: string | null;
}): Promise<DirectCollectionResult> {
  const { subscription, plan } = input;
  const now = new Date().toISOString();
  return input.inTransaction(async (tx) => {
    const attempt = await tx.createCollectionAttempt({
      id: newDirectCollectionAttemptId(),
      ...tenantOf(subscription),
      subscriptionId: subscription.id,
      transferId: null,
      token: plan.token,
      amount: plan.amount,
      dueAt: input.dueAt,
      attemptedAt: now,
      status: "skipped",
      signature: null,
      error: "The chain shows this period was already collected",
      metadata: {
        source: input.trigger,
        direct: true,
        initiatedByKeyId: input.initiatedByKeyId,
        alreadyCollected: true,
      },
      createdAt: now,
      updatedAt: now,
      idempotencyKey: input.idempotencyKey,
    });
    if (attempt === null) {
      throw conflict("A collection for this period is already in flight");
    }
    const advanced = await tx.updateSubscription(advanceInput(subscription, input.advance));
    if (advanced === null) throw conflict("The subscription changed concurrently");
    return { outcome: "already_collected", subscription: advanced, attempt };
  });
}

/** The period a confirmed pull charged, in seconds, as the chain's transfer event reports it. */
type ChargedPeriod = { startTs: bigint };

/**
 * Reads the period a confirmed pull charged from its transfer event.
 *
 * @throws AppError `CONFLICT` when the transaction is not readable yet or carries no transfer
 *   event for the subscription: nothing is guessed, and the attempt is left for the next run.
 */
async function readChargedPeriod(
  rpc: ReturnType<typeof createClusterRpc>,
  input: {
    signature: Signature;
    subscriptionPda: Address;
    attempt: PaymentSubscriptionCollectionAttemptRow;
  }
): Promise<ChargedPeriod> {
  const charged = await readChargedSubscriptionPeriod(rpc, input);
  if (charged === null) {
    logEvent("warn", {
      event: "sdp_api_direct_subscription_collection_event_unread",
      organization_id: input.attempt.organization_id,
      project_id: input.attempt.project_id,
      subscription_id: input.attempt.subscription_id,
      attempt_id: input.attempt.id,
      signature: input.signature,
    });
    throw conflict("The collection landed but its charged period is not readable yet");
  }
  return charged;
}

/** An orphaned send's charged period, or null while its event is not readable. */
async function readOrphanChargedPeriod(
  rpc: ReturnType<typeof createClusterRpc>,
  repo: Pick<PaymentSubscriptionsRepository, "getSubscriptionById" | "getPlanById">,
  attempt: PaymentSubscriptionCollectionAttemptRow,
  signature: Signature
): Promise<ChargedPeriod | null> {
  const key = { organizationId: attempt.organization_id, projectId: attempt.project_id };
  const subscription = await repo.getSubscriptionById({
    ...key,
    subscriptionId: attempt.subscription_id,
  });
  const plan =
    subscription === null ? null : await repo.getPlanById({ ...key, planId: subscription.plan_id });
  if (subscription === null || plan === null) {
    throw internalError(`Collection attempt ${attempt.id} has no subscription or plan`);
  }
  return readChargedSubscriptionPeriod(rpc, {
    signature,
    subscriptionPda: await subscriptionPdaOf(subscription, plan),
  });
}

/** The subscription's delegation account on chain, which a transfer event names. */
async function subscriptionPdaOf(
  subscription: PaymentSubscriptionRow,
  plan: PaymentSubscriptionPlanRow
): Promise<Address> {
  const { planPda } = await derivePlanAddresses(plan);
  const subscriber = assertValidAddress(subscription.subscriber_address, "subscriberAddress");
  const [subscriptionPda] = await findSubscriptionDelegationPda({ planPda, subscriber });
  return subscriptionPda;
}

/**
 * The writes that settle a confirmed pull on the period the chain charged: the attempt moves to
 * that period, and the subscription's due time moves past it, compare-and-swap on the due time it
 * read. The next period starts one period length after the charged one (the event's end is capped
 * at the plan's end, which is not when the next period starts).
 */
function confirmedWrites(input: {
  attemptKey: { attemptId: string; organizationId: string; projectId: string };
  subscription: PaymentSubscriptionRow;
  plan: PaymentSubscriptionPlanRow;
  signature: Signature;
  charged: ChargedPeriod;
}) {
  const { startTs } = input.charged;
  const dueAt = iso(startTs);
  return {
    attempt: {
      ...input.attemptKey,
      status: "confirmed" as const,
      signature: input.signature,
      dueAt,
      updatedAt: new Date().toISOString(),
    },
    subscription: advanceInput(input.subscription, {
      currentPeriodStartAt: dueAt,
      nextCollectionDueAt: iso(startTs + BigInt(input.plan.period_hours) * PERIOD_UNITS),
    }),
  };
}

/**
 * Refuses to settle a pull on a period another live attempt of the subscription holds: the write
 * matched nothing because of it, so it is logged and left for review instead of overwritten.
 *
 * @throws AppError `CONFLICT` when another attempt holds the period; returns otherwise.
 */
async function refuseIfPeriodHeld(
  repo: Pick<PaymentSubscriptionsRepository, "getCollectionAttemptByDue">,
  attempt: Pick<
    PaymentSubscriptionCollectionAttemptRow,
    "id" | "organization_id" | "project_id" | "subscription_id"
  >,
  dueAt: string
): Promise<void> {
  const holder = await repo.getCollectionAttemptByDue({
    organizationId: attempt.organization_id,
    projectId: attempt.project_id,
    subscriptionId: attempt.subscription_id,
    dueAt,
    statuses: COLLECTION_ATTEMPT_STATUSES_BLOCKING_NEW_CYCLE,
  });
  if (holder === null || holder.id === attempt.id) return;
  logEvent("error", {
    event: "sdp_api_direct_subscription_collection_period_held",
    organization_id: attempt.organization_id,
    project_id: attempt.project_id,
    subscription_id: attempt.subscription_id,
    attempt_id: attempt.id,
    holding_attempt_id: holder.id,
    due_at: dueAt,
  });
  throw conflict("The collection landed in a period another collection attempt holds");
}

/** The write that moves a subscription's due time on, compare-and-swap on the one it read. */
function advanceInput(
  subscription: PaymentSubscriptionRow,
  next: { currentPeriodStartAt: string; nextCollectionDueAt: string }
): UpdatePaymentSubscriptionInput {
  return {
    subscriptionId: subscription.id,
    ...tenantOf(subscription),
    ...next,
    failedCollectionAttempts: 0,
    expectedNextCollectionDueAt: subscription.next_collection_due_at,
    updatedAt: new Date().toISOString(),
  };
}

/** Advances the due time and resets the failures. */
async function moveDue(
  repo: DirectCollectionRepository,
  subscription: PaymentSubscriptionRow,
  next: { currentPeriodStartAt: string; nextCollectionDueAt: string }
): Promise<PaymentSubscriptionRow> {
  const moved = await repo.updateSubscription(advanceInput(subscription, next));
  if (moved === null) throw conflict("The subscription changed concurrently");
  return moved;
}

/** The 409 for a collection whose plan's destination left the project or was archived. */
export function destinationUnavailable(): AppError {
  return conflict(
    "The subscription plan's destination is unavailable; archive this plan and create a new one"
  );
}

function planKeyOf(plan: PaymentSubscriptionPlanRow) {
  return { planId: plan.id, organizationId: plan.organization_id, projectId: plan.project_id };
}

/**
 * Pauses a subscription whose plan's destination is not live, before anything is signed, so the
 * job stops selecting it. Compare-and-swap on the status it read: a concurrent cancel wins.
 */
async function pauseForUnavailableDestination(
  repo: DirectCollectionRepository,
  subscription: PaymentSubscriptionRow
): Promise<void> {
  const paused = await repo.updateSubscription({
    subscriptionId: subscription.id,
    ...tenantOf(subscription),
    status: "paused",
    pausedReason: "destination_unavailable",
    expectedStatus: subscription.status,
    updatedAt: new Date().toISOString(),
  });
  if (paused !== null) {
    logEvent("warn", {
      event: "sdp_api_direct_subscription_paused",
      reason: "destination_unavailable",
      organization_id: subscription.organization_id,
      project_id: subscription.project_id,
      subscription_id: subscription.id,
    });
  }
}

/**
 * Points the subscription's due time at the period about to be attempted, so the attempt and the
 * due list agree on it: after missed periods, or an unpause mid-period, they differ. The failure
 * count carries over: only a collection or an unpause resets it.
 */
async function alignDuePeriod(
  repo: DirectCollectionRepository,
  subscription: PaymentSubscriptionRow,
  dueAt: string
): Promise<PaymentSubscriptionRow> {
  if (
    subscription.next_collection_due_at === dueAt &&
    subscription.current_period_start_at === dueAt
  ) {
    return subscription;
  }
  const aligned = await repo.updateSubscription({
    subscriptionId: subscription.id,
    ...tenantOf(subscription),
    currentPeriodStartAt: dueAt,
    nextCollectionDueAt: dueAt,
    expectedNextCollectionDueAt: subscription.next_collection_due_at,
    updatedAt: new Date().toISOString(),
  });
  if (aligned === null) throw conflict("The subscription changed concurrently");
  return aligned;
}

function failureMessage(error: unknown): string {
  if (error instanceof AppError) return error.message;
  if (isCustodySigningDeadline(error)) return "The puller's custody provider did not sign in time";
  return "The collection failed";
}

/**
 * Why a failed period pauses the subscription, or null when it does not. A custody policy refusal
 * pauses it at once. The limit pauses it with `custody_approval_required` when this failure was the
 * puller's custody not signing in time (it is waiting for a person, which the puller's standing
 * rule should make unnecessary), and with `failed_attempts` otherwise.
 */
function pauseReasonFor(error: unknown, failures: number): PaymentSubscriptionPauseReason | null {
  if (error instanceof AppError && error.code === "CUSTODY_POLICY_REFUSED") {
    return "custody_policy_refused";
  }
  if (failures < RECURRING_PAYMENT_COLLECTION_CONFIG.maxFailedAttemptsBeforePause) return null;
  return isCustodySigningDeadline(error) ? "custody_approval_required" : "failed_attempts";
}

/** The write that counts a failed period, compare-and-swap on the status it read. */
function failureInput(
  subscription: PaymentSubscriptionRow,
  error: unknown
): UpdatePaymentSubscriptionInput {
  const failures = subscription.failed_collection_attempts + 1;
  const pausedReason = pauseReasonFor(error, failures);
  const counted = {
    subscriptionId: subscription.id,
    ...tenantOf(subscription),
    failedCollectionAttempts: failures,
    expectedStatus: subscription.status,
    // A collection that landed since moved the due time on and reset the count: this stale
    // failure then matches nothing and the transaction rolls back.
    expectedNextCollectionDueAt: subscription.next_collection_due_at,
    updatedAt: new Date().toISOString(),
  };
  return pausedReason === null ? counted : { ...counted, status: "paused", pausedReason };
}

import {
  decideRecurringPaymentCancelTransition,
  firstRecurringPaymentDueAfter,
  getRecurringPaymentOperationStaleBefore,
  nextRecurringPaymentCollectionDueAt,
  type RecurringPaymentLifecycleOperation,
} from "@sdp/payments/recurring-payment-lifecycle";
import { createClusterRpc } from "@sdp/rpc/factory";
import { assertValidAddress } from "@sdp/solana/address";
import type { MovementOf } from "@sdp/types/movements";
import {
  IN_FLIGHT_COLLECTION_ATTEMPT_STATUSES,
  IN_FLIGHT_RECURRING_PAYMENT_ATTEMPT_STATUSES,
  isCanceledRecurringPaymentStatus,
  isPendingActivationRecurringPaymentStatus,
  isRecurringPaymentLifecycleClaimableStatus,
  isSubscriptionCancelableByRecurringPayment,
  type PaymentRecurringPaymentLifecycleAttemptStage,
  RECURRING_PAYMENT_CANCEL_PROCESSING_STATUS,
  RECURRING_PAYMENT_LIFECYCLE_TRANSITIONS,
  RECURRING_PAYMENT_PAUSE_REASONS,
  type RecurringPaymentLifecycleClaimableStatus,
  type RecurringPaymentPauseReason,
} from "@sdp/types/payments";
import type {
  Account,
  Address,
  Instruction,
  MaybeAccount,
  Signature,
  TransactionSigner,
} from "@solana/kit";
import type { SubscriptionDelegation } from "@solana/subscriptions";
import * as subscriptionsProgram from "@solana/subscriptions";
import { z } from "zod";
import { getDb } from "@/db/client";
import type {
  PaymentRecurringPaymentLifecycleAttemptRow,
  PaymentRecurringPaymentRow,
  PaymentRecurringPaymentsRepository,
  RecurringPaymentLease,
} from "@/db/repositories/payment-recurring-payments.repository";
import { createPostgresPaymentRecurringPaymentsRepository } from "@/db/repositories/payment-recurring-payments.repository.postgres";
import type {
  PaymentSubscriptionRow,
  PaymentSubscriptionsRepository,
} from "@/db/repositories/payment-subscriptions.repository";
import { createPostgresPaymentSubscriptionsRepository } from "@/db/repositories/payment-subscriptions.repository.postgres";
import {
  createPaymentRecurringPaymentsRepository,
  createPaymentSubscriptionsRepository,
} from "@/db/repositories/repository-factory";
import { AppError, badRequest, conflict, internalError, notFound } from "@/lib/errors";
import { currentMandateActivator } from "@/lib/money-principal";
import { createTenantScope } from "@/lib/tenant-scope";
import { getLogger } from "@/runtime/logger";
import { logEvent } from "@/runtime/money-path-events";
import { assertSynchronousCustodyWallet } from "@/services/custody/execution-mode";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import { assertAutomatedWallet } from "@/services/custody/wallet-signing-mode";
import { resolveSolanaCounterpartyAccount } from "@/services/payments/counterparty-account-resolution";
import { isDefiniteSubmissionError } from "@/services/sponsorship-submission";
import type { CustodyWallet } from "@/services/stores/custody-config.store";
import type { Env } from "@/types/env";
import { revokeSubscriptionAuthorityAfterCancel } from "./authority-revocation";
import {
  assertRecurringPaymentSourceWallet,
  assertRecurringPaymentTerms,
  confirmSubscriptionSignature,
  createSubscriptionStepStore,
  isSubscriptionDelegationCanceled,
  lockLiveActivatingKey,
  parseNullableStoredSignature,
  ResumedStepUnsettledError,
  readRecurringPaymentStep,
  recipientUnavailable,
  recurringPaymentErrorMessage,
  recurringPaymentLease,
  refuseWhileSubscriptionAuthorityRevokes,
  type SubscriptionStep,
  savedStepSend,
  sendSubscriptionInstructions,
} from "./shared";

/** Cancel is an exit: money admission never refuses it (ADR 0002). */
const CANCEL_MOVEMENT = "recurring.cancel" satisfies MovementOf<"recurring_payments">;
const CANCEL_FAILED_MESSAGE = "Recurring payment cancellation failed on-chain";

/** A new lifecycle attempt id. */
function newLifecycleAttemptId(): string {
  return `prpl_${crypto.randomUUID()}`;
}

/**
 * What a cancel attempt records about its claim (HOO-2340): the status it claimed the schedule
 * from and, for a paused one, its pause reason, which the claim clears. A cancel that definitely
 * failed puts a paused schedule back to paused with that reason and a running one back to active.
 */
const cancelAttemptMetadataSchema = z.discriminatedUnion("claimedFrom", [
  z.object({ claimedFrom: z.literal("active"), pausedReason: z.null() }),
  z.object({
    claimedFrom: z.literal("paused"),
    pausedReason: z.enum(RECURRING_PAYMENT_PAUSE_REASONS),
  }),
]);

/**
 * Refuses a cancel the schedule's status does not allow: one already in flight and not yet stale,
 * or a status cancel never claims. A canceled schedule, a claimable one and a stale `canceling` one
 * pass.
 *
 * @param input.recurringPayment - The schedule as read.
 * @param input.sourceWallet - The custody wallet it must be pinned to.
 * @param input.nowIso - Now, for the stale window.
 * @throws AppError `CONFLICT` when the cancel cannot proceed.
 */
function assertCancelPreconditions(input: {
  recurringPayment: PaymentRecurringPaymentRow;
  sourceWallet: CustodyWallet;
  nowIso: string;
}): void {
  assertRecurringPaymentSourceWallet(input.recurringPayment, input.sourceWallet);

  const transition = decideRecurringPaymentCancelTransition({
    status: input.recurringPayment.status,
    updatedAt: input.recurringPayment.updated_at,
    nowIso: input.nowIso,
  });
  if (
    transition === "already_final" ||
    transition === "claimable" ||
    transition === "recoverable"
  ) {
    return;
  }
  if (transition === "processing") {
    throw conflict("Recurring payment cancel is already processing");
  }
  throw conflict("Recurring payment cannot be canceled from this status");
}

/**
 * The cancel attempt a claim runs under: the in-flight one a stale claim resumes, or a new one
 * recording the status the schedule was claimed from. Runs inside the claim's transaction, so a
 * failure here rolls the claim back with it.
 *
 * @param input.recurringRepo - The claim transaction's repository.
 * @param input.claimed - The schedule as claimed (`canceling`).
 * @param input.claimedFrom - Its status before the claim; null when the claim took over a stale
 *   `canceling` one, whose in-flight attempt its own claim wrote.
 * @param input.pausedReason - Its pause reason before the claim, set exactly when it was paused.
 * @param input.organizationId - Tenant organization.
 * @param input.projectId - Tenant project.
 * @param input.nowIso - Claim time.
 * @param input.idempotencyKey - The request's key, or null for the cron.
 * @returns The attempt to run.
 */
async function getOrCreateCancelAttempt(input: {
  recurringRepo: PaymentRecurringPaymentsRepository;
  claimed: PaymentRecurringPaymentRow;
  claimedFrom: RecurringPaymentLifecycleClaimableStatus | null;
  pausedReason: RecurringPaymentPauseReason | null;
  organizationId: string;
  projectId: string;
  nowIso: string;
  idempotencyKey: string | null;
}): Promise<PaymentRecurringPaymentLifecycleAttemptRow> {
  const existing = await input.recurringRepo.getLatestLifecycleAttempt({
    organizationId: input.organizationId,
    projectId: input.projectId,
    recurringPaymentId: input.claimed.id,
    operation: "cancel",
    statuses: IN_FLIGHT_RECURRING_PAYMENT_ATTEMPT_STATUSES,
  });

  if (existing) {
    // A stale claim resumes the in-flight attempt under its original key, or
    // records this request's key on it when it has none (same transaction).
    // An attempt another key answers for is that request's: finishing it here
    // would leave this key with no attempt, so a retry once its record expires
    // would run again. It is refused as in flight, unstored, and the
    // transaction rolls the claim back; the cron finishes the attempt (as
    // collect does).
    if (
      input.idempotencyKey !== null &&
      existing.idempotency_key !== null &&
      existing.idempotency_key !== input.idempotencyKey
    ) {
      throw conflict("Recurring payment cancel is already processing");
    }
    if (input.idempotencyKey === null || existing.idempotency_key !== null) {
      return existing;
    }
    const adopted = await input.recurringRepo.updateLifecycleAttempt({
      attemptId: existing.id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      adoptIdempotencyKey: input.idempotencyKey,
      updatedAt: input.nowIso,
    });
    if (adopted === null) {
      throw conflict("Recurring payment lifecycle attempt changed concurrently");
    }
    return adopted;
  }

  if (input.claimedFrom === null) {
    throw internalError("A stale recurring payment cancel claim has no in-flight attempt");
  }
  const attempt = await input.recurringRepo.createLifecycleAttempt({
    id: newLifecycleAttemptId(),
    organizationId: input.organizationId,
    projectId: input.projectId,
    recurringPaymentId: input.claimed.id,
    operation: "cancel",
    status: "processing",
    stage: "claim",
    signature: null,
    error: null,
    metadata: cancelAttemptMetadataSchema.parse({
      claimedFrom: input.claimedFrom,
      pausedReason: input.pausedReason,
    }),
    createdAt: input.nowIso,
    updatedAt: input.nowIso,
    idempotencyKey: input.idempotencyKey,
  });
  if (!attempt) {
    throw internalError("Failed to journal recurring payment lifecycle");
  }
  return attempt;
}

/**
 * A keyed request for a schedule already in the operation's final state runs
 * nothing, but its key is still answered: a confirmed attempt records it, so a
 * retry once the key's shared record has expired is answered from the attempt
 * instead of running the operation on a schedule that has moved on since. The
 * cron (no key) records nothing.
 */
async function answerFinalLifecycle(input: {
  recurringRepo: PaymentRecurringPaymentsRepository;
  operation: RecurringPaymentLifecycleOperation;
  organizationId: string;
  projectId: string;
  recurringPayment: PaymentRecurringPaymentRow;
  idempotencyKey: string | null;
}): Promise<PaymentRecurringPaymentRow> {
  if (input.idempotencyKey === null) {
    return input.recurringPayment;
  }
  const answeredAt = new Date().toISOString();
  const attempt = await input.recurringRepo.createLifecycleAttempt({
    id: newLifecycleAttemptId(),
    organizationId: input.organizationId,
    projectId: input.projectId,
    recurringPaymentId: input.recurringPayment.id,
    operation: input.operation,
    status: "confirmed",
    stage: "finalize",
    signature: null,
    error: null,
    metadata: {},
    createdAt: answeredAt,
    updatedAt: answeredAt,
    idempotencyKey: input.idempotencyKey,
  });
  if (!attempt) {
    throw internalError(`Failed to journal recurring payment ${input.operation}`);
  }
  return input.recurringPayment;
}

/**
 * Fails a cancel attempt nothing it sent can still land on and, in the same transaction, puts the
 * schedule back from `canceling` to the status its claim took it from, with the pause reason it had
 * when that was `paused`. Both writes are compare-and-sets.
 *
 * @param input.env - Runtime environment.
 * @param input.attempt - The cancel attempt, whose metadata records the claim.
 * @param input.claimedUpdatedAt - The schedule's `updated_at` as this run's claim wrote it.
 * @param input.organizationId - Tenant organization.
 * @param input.projectId - Tenant project.
 * @param input.stage - The stage it failed at.
 * @param input.error - The failure.
 * @param input.failedAt - The failure's time.
 * @throws AppError `CONFLICT` when the attempt or the schedule changed meanwhile.
 */
async function recordCancelFailure(input: {
  env: Env;
  attempt: PaymentRecurringPaymentLifecycleAttemptRow;
  claimedUpdatedAt: string;
  organizationId: string;
  projectId: string;
  stage: PaymentRecurringPaymentLifecycleAttemptStage;
  error: Error;
  failedAt: string;
  /** A run another one took over writes nothing: the schedule is that run's now. */
  lease: RecurringPaymentLease;
}): Promise<void> {
  const claim = cancelAttemptMetadataSchema.parse(input.attempt.metadata);
  const restored =
    claim.claimedFrom === "active"
      ? { status: "active" as const, pausedReason: null }
      : { status: "paused" as const, pausedReason: claim.pausedReason };
  await getDb(input.env).transaction(async (tx) => {
    const recurringRepo = createPostgresPaymentRecurringPaymentsRepository(tx);
    await recurringRepo.assertRecurringPaymentLease(input.lease);
    const updatedAttempt = await recurringRepo.updateLifecycleAttempt({
      attemptId: input.attempt.id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      status: "failed",
      stage: input.stage,
      error: recurringPaymentErrorMessage(input.error),
      updatedAt: input.failedAt,
    });
    if (updatedAttempt === null)
      throw conflict("Recurring payment lifecycle attempt changed concurrently");

    const updatedRecurringPayment = await recurringRepo.releaseRecurringPaymentCancelClaim({
      recurringPaymentId: input.attempt.recurring_payment_id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      ...restored,
      claimedUpdatedAt: input.claimedUpdatedAt,
      updatedAt: input.failedAt,
    });
    if (updatedRecurringPayment === null)
      throw conflict("Recurring payment lifecycle changed concurrently");
  });
}

async function preserveRecoverableLifecycleAttempt(input: {
  env: Env;
  lease: RecurringPaymentLease;
  attempt: PaymentRecurringPaymentLifecycleAttemptRow;
  organizationId: string;
  projectId: string;
  recurringPaymentId: string;
  stage: PaymentRecurringPaymentLifecycleAttemptStage;
  /** Null when the chain shows the operation but this run never had its signature. */
  signature: Signature | null;
  error: Error;
  failedAt: string;
  confirmedOnChain: boolean;
}): Promise<void> {
  try {
    // A run another one took over writes nothing: the attempt is that run's now.
    await getDb(input.env).transaction(async (tx) => {
      const recurringRepo = createPostgresPaymentRecurringPaymentsRepository(tx);
      await recurringRepo.assertRecurringPaymentLease(input.lease);
      await recurringRepo.updateLifecycleAttempt({
        attemptId: input.attempt.id,
        organizationId: input.organizationId,
        projectId: input.projectId,
        stage: input.stage,
        signature: input.signature,
        error: recurringPaymentErrorMessage(input.error),
        updatedAt: input.failedAt,
      });
    });
  } catch (journalError) {
    if (!(journalError instanceof Error)) throw journalError;
    getLogger().error(
      {
        error: recurringPaymentErrorMessage(journalError),
        operation: "cancel",
        recurring_payment_id: input.recurringPaymentId,
      },
      "Failed to preserve recoverable recurring payment lifecycle attempt"
    );
  }

  getLogger().error(
    {
      confirmed_on_chain: input.confirmedOnChain,
      error: recurringPaymentErrorMessage(input.error),
      operation: "cancel",
      recurring_payment_id: input.recurringPaymentId,
    },
    "Recurring payment lifecycle left recoverable after submission"
  );
}

/**
 * Finalizes a cancel that landed on chain, in one transaction: the subscription `canceled`, the
 * schedule `canceling` to `canceled` under compare-and-set, and the attempt `confirmed` with its
 * signature.
 *
 * @param input.env - Runtime environment.
 * @param input.organizationId - Tenant organization.
 * @param input.projectId - Tenant project.
 * @param input.recurringPayment - The claimed schedule.
 * @param input.subscription - Its subscription.
 * @param input.attempt - The cancel attempt.
 * @param input.signature - The cancel's signature; null when an earlier run's send landed before
 *   it saved the signature.
 * @returns The canceled schedule.
 * @throws AppError `INTERNAL_ERROR` when any write did not land as expected.
 */
async function finalizeRecurringPaymentCancel(input: {
  env: Env;
  organizationId: string;
  projectId: string;
  recurringPayment: PaymentRecurringPaymentRow;
  subscription: PaymentSubscriptionRow;
  attempt: PaymentRecurringPaymentLifecycleAttemptRow;
  signature: Signature | null;
  lease: RecurringPaymentLease;
}): Promise<PaymentRecurringPaymentRow> {
  const finalizedAt = new Date().toISOString();
  const recurringStatus = RECURRING_PAYMENT_LIFECYCLE_TRANSITIONS.cancel.finalStatus;
  const subscriptionStatus = "canceled";

  return getDb(input.env).transaction(async (tx) => {
    const recurringRepo = createPostgresPaymentRecurringPaymentsRepository(tx);
    const subscriptionsRepo = createPostgresPaymentSubscriptionsRepository(tx);
    await recurringRepo.assertRecurringPaymentLease(input.lease);

    const updatedSubscription = await subscriptionsRepo.updateSubscription({
      subscriptionId: input.subscription.id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      status: subscriptionStatus,
      cancelAt: finalizedAt,
      canceledAt: finalizedAt,
      updatedAt: finalizedAt,
    });
    const updatedRecurringPayment = await recurringRepo.updateRecurringPaymentLifecycle({
      recurringPaymentId: input.recurringPayment.id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      status: recurringStatus,
      expectedStatus: RECURRING_PAYMENT_CANCEL_PROCESSING_STATUS,
      updatedAt: finalizedAt,
    });
    const updatedAttempt = await recurringRepo.updateLifecycleAttempt({
      attemptId: input.attempt.id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      status: "confirmed",
      stage: "finalize",
      signature: input.signature,
      error: null,
      updatedAt: finalizedAt,
    });

    if (
      !updatedSubscription ||
      updatedSubscription.status !== subscriptionStatus ||
      !updatedRecurringPayment ||
      updatedRecurringPayment.status !== recurringStatus ||
      !updatedAttempt ||
      updatedAttempt.status !== "confirmed" ||
      updatedAttempt.signature !== input.signature
    ) {
      throw internalError("Failed to finalize recurring payment lifecycle");
    }

    return updatedRecurringPayment;
  });
}

/**
 * Finalizes a cancel that landed. A cancel is terminal (HOO-2339), so when `releaseAuthority` is
 * `inline` it then revokes the subscription authority the schedule used, if no other live schedule
 * on the same wallet and mint needs it; otherwise the authority stays for the sweep, which revokes
 * an idle one on its next run. The revoke runs once the cancel has committed and never fails it.
 *
 * @param input - What {@link finalizeRecurringPaymentCancel} takes, plus the revoke's signer.
 * @param input.sourceWallet - The schedule's custody wallet, which granted the authority.
 * @param input.tokenMint - The mint the authority is for.
 * @param input.releaseAuthority - Whether this request revokes the authority or leaves it to the
 *   sweep.
 * @returns The canceled recurring payment.
 */
async function finalizeCancelAndReleaseAuthority(
  input: Parameters<typeof finalizeRecurringPaymentCancel>[0] & {
    sourceWallet: CustodyWallet;
    tokenMint: Address;
    releaseAuthority: CancelAuthorityRelease;
  }
): Promise<PaymentRecurringPaymentRow> {
  const finalized = await finalizeRecurringPaymentCancel(input);
  const authorityAddress = input.subscription.subscription_authority_address;
  if (input.releaseAuthority === "inline" && authorityAddress !== null) {
    await revokeSubscriptionAuthorityAfterCancel(input.env, {
      organization_id: input.organizationId,
      project_id: input.projectId,
      custody_wallet_id: input.sourceWallet.id,
      wallet_address: input.sourceWallet.publicKey,
      token: input.tokenMint,
      subscription_authority_address: authorityAddress,
    });
  }
  return finalized;
}

/**
 * Whether a collection of the schedule's due period was already in flight when its cancel claimed
 * it. None can start after the claim (a collection claims only an `active` schedule), so the
 * answer only goes from true to false. One database read, no RPC.
 *
 * @param subscriptionsRepo - The tenant's subscriptions repository.
 * @param input.subscriptionId - The schedule's subscription.
 * @param input.dueAt - The schedule's due period; null when it has none.
 * @returns Whether an attempt at that period is pending or processing.
 */
async function hasCollectionInFlight(
  subscriptionsRepo: PaymentSubscriptionsRepository,
  input: { organizationId: string; projectId: string; subscriptionId: string; dueAt: string | null }
): Promise<boolean> {
  if (input.dueAt === null) return false;
  const attempt = await subscriptionsRepo.getCollectionAttemptByDue({
    organizationId: input.organizationId,
    projectId: input.projectId,
    subscriptionId: input.subscriptionId,
    dueAt: input.dueAt,
    statuses: IN_FLIGHT_COLLECTION_ATTEMPT_STATUSES,
  });
  return attempt !== null;
}

/**
 * The cancel to send (HOO-2339). With a delegation, cancel-now: it ends the delegation at once, so
 * the plan cannot be pulled from again. It takes the plan owner's signature too, which is the same
 * custody wallet: activation creates the plan with it as owner, subscriber and only puller. With
 * none, a collection was in flight at the claim, and cancel-now would make the program refuse it:
 * the program's plain cancel lets it land and ends the delegation with its period, the authority
 * revoke waiting for it to settle.
 *
 * @param input.delegation - The delegation cancel-now binds to, or null to send the plain cancel.
 * @param input.signer - The custody wallet's signer.
 * @param input.planPda - The plan.
 * @param input.subscriptionPda - The subscription delegation.
 * @returns The instruction.
 */
function cancelInstruction(input: {
  delegation: Account<SubscriptionDelegation> | null;
  signer: TransactionSigner;
  planPda: Address;
  subscriptionPda: Address;
}): Promise<Instruction> {
  if (input.delegation === null) {
    return subscriptionsProgram.getCancelSubscriptionOverlayInstructionAsync({
      planPda: input.planPda,
      subscriber: input.signer,
      subscriptionPda: input.subscriptionPda,
    });
  }
  return subscriptionsProgram.getCancelSubscriptionNowOverlayInstructionAsync({
    expectedCurrentPeriodStartTs: input.delegation.data.currentPeriodStartTs,
    merchant: input.signer,
    planPda: input.planPda,
    subscriber: input.signer,
    subscriptionPda: input.subscriptionPda,
  });
}

/**
 * The delegation a cancel-now binds to, since the program checks the period it was signed for:
 * the one a resumed attempt already read, or one `confirmed` read (a fresh cancel's only RPC before
 * its send). One a cancel already ended is sent anyway: the program refuses it, and the refusal
 * settles from a `finalized` read. A plain cancel binds to none and reads nothing.
 *
 * @param endsNow - Whether the cancel is a cancel-now.
 * @param known - The delegation as already read, or null.
 * @param read - Reads it at a commitment.
 * @returns The delegation, or null for a plain cancel.
 * @throws AppError `CONFLICT` when it is not on chain.
 */
async function delegationToCancel(
  endsNow: boolean,
  known: MaybeAccount<SubscriptionDelegation> | null,
  read: (commitment: "confirmed") => Promise<MaybeAccount<SubscriptionDelegation>>
): Promise<Account<SubscriptionDelegation> | null> {
  if (!endsNow) return null;
  const delegation = known ?? (await read("confirmed"));
  if (!delegation.exists) {
    throw conflict("Subscription was not found on-chain");
  }
  return delegation;
}

/**
 * Who revokes a canceled schedule's subscription authority: the cancel itself, right after it
 * lands, or the sweep's next run. Revoke-and-cancel cancels many schedules in one request and
 * leaves it to the sweep.
 */
export type CancelAuthorityRelease = "inline" | "sweep";

/**
 * Cancels a schedule that went on chain, running or paused: claims it as `canceling` with a
 * compare-and-set from the status read (or takes over a stale claim), signs the Subscriptions
 * cancel as an exit (money admission never refuses it, ADR 0002; an API key's wallet scope bounds
 * it at the route's authorize step, HOO-2337), and finalizes it once it lands. A stale claim
 * settles from the chain first.
 *
 * @param input.env - Runtime environment.
 * @param input.organizationId - Tenant organization.
 * @param input.projectId - Tenant project.
 * @param input.sourceWallet - The schedule's custody wallet.
 * @param input.recurringPayment - The schedule as read.
 * @param input.idempotencyKey - The request's key, written on the attempt; null for the cron.
 * @param input.releaseAuthority - Whether the cancel revokes the authority itself.
 * @returns The canceled schedule.
 * @throws AppError `CONFLICT` when the status does not allow a cancel or another claim won.
 */
async function runRecurringPaymentCancel(input: {
  env: Env;
  organizationId: string;
  projectId: string;
  sourceWallet: CustodyWallet;
  recurringPayment: PaymentRecurringPaymentRow;
  idempotencyKey: string | null;
  releaseAuthority: CancelAuthorityRelease;
}): Promise<PaymentRecurringPaymentRow> {
  const recurringRepo = createPaymentRecurringPaymentsRepository(
    input.env,
    createTenantScope(input)
  );
  const subscriptionsRepo = createPaymentSubscriptionsRepository(
    input.env,
    createTenantScope(input)
  );
  const nowIso = new Date().toISOString();

  assertCancelPreconditions({ ...input, nowIso });
  if (isCanceledRecurringPaymentStatus(input.recurringPayment.status)) {
    return answerFinalLifecycle({
      ...input,
      operation: "cancel",
      recurringRepo,
      recurringPayment: input.recurringPayment,
    });
  }

  await new CustodyRuntimeTargets(getDb(input.env), input.env).admitRuntimeExecution({
    organizationId: input.organizationId,
    projectId: input.projectId,
    custodyWalletId: input.sourceWallet.id,
  });

  const status = input.recurringPayment.status;
  const claimedFrom = isRecurringPaymentLifecycleClaimableStatus("cancel", status) ? status : null;
  const claimResult = await getDb(input.env).transaction(async (tx) => {
    const transactionRepo = createPostgresPaymentRecurringPaymentsRepository(tx);
    const claimed = await transactionRepo.claimRecurringPaymentCancel({
      recurringPaymentId: input.recurringPayment.id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      claimedFrom,
      pausedReason: input.recurringPayment.paused_reason,
      updatedAt: new Date().toISOString(),
      staleBefore: getRecurringPaymentOperationStaleBefore(nowIso),
    });
    if (!claimed) return null;
    const attempt = await getOrCreateCancelAttempt({
      recurringRepo: transactionRepo,
      claimed,
      claimedFrom,
      pausedReason: input.recurringPayment.paused_reason,
      organizationId: input.organizationId,
      projectId: input.projectId,
      nowIso,
      idempotencyKey: input.idempotencyKey,
    });
    return { claimed, attempt };
  });

  if (!claimResult) {
    throw conflict(
      claimedFrom === null
        ? "Recurring payment cancel is already processing"
        : "Recurring payment changed before it could be canceled"
    );
  }
  const { claimed } = claimResult;
  let { attempt } = claimResult;
  const lease = recurringPaymentLease(claimed, "cancel");

  let currentStage: PaymentRecurringPaymentLifecycleAttemptStage = attempt.stage;
  let signature = parseNullableStoredSignature(attempt.signature);
  let confirmedOnChain = false;
  // An attempt an earlier run left at `submit` reached the send, saved or not
  // (HOO-2044). Claiming it took the stale window, so the chain settles it.
  const resumedAtSubmit = attempt.stage === "submit";

  try {
    if (!claimed.plan_pda || !claimed.subscription_id || !claimed.subscription_pda) {
      throw conflict("Recurring payment is missing on-chain subscription records");
    }

    const subscription = await subscriptionsRepo.getSubscriptionById({
      subscriptionId: claimed.subscription_id,
      organizationId: input.organizationId,
      projectId: input.projectId,
    });
    if (!subscription) {
      throw notFound("Subscription");
    }
    const plan = await subscriptionsRepo.getPlanById({
      planId: subscription.plan_id,
      organizationId: input.organizationId,
      projectId: input.projectId,
    });
    if (!plan) {
      throw notFound("Subscription plan");
    }
    const tokenMint = assertValidAddress(plan.token, "tokenMint");

    if (!isSubscriptionCancelableByRecurringPayment(subscription.status)) {
      throw conflict("Subscription cannot be canceled from this status");
    }

    const planPda = assertValidAddress(claimed.plan_pda, "planPda");
    const subscriptionPda = assertValidAddress(claimed.subscription_pda, "subscriptionPda");
    const rpc = createClusterRpc();
    const readDelegation = (commitment: "finalized" | "confirmed") =>
      subscriptionsProgram.fetchMaybeSubscriptionDelegation(rpc, subscriptionPda, { commitment });
    const endsNow = !(await hasCollectionInFlight(subscriptionsRepo, {
      organizationId: input.organizationId,
      projectId: input.projectId,
      subscriptionId: subscription.id,
      dueAt: claimed.next_collection_due_at,
    }));
    // Either cancel counts as landed. Whether one is in flight can change between runs, so an
    // earlier run may have sent the plain cancel; its delegation stays pullable until the period
    // ends, but only by this custody wallet, which never collects a canceled schedule.
    const isCanceled = isSubscriptionDelegationCanceled;
    // The program refuses a cancel once the subscription is canceled: by an earlier cancel, or one
    // the wallet's owner signed outside SDP. When this send cannot have landed, the chain decides,
    // and a canceled delegation finalizes instead of rolling back. An unreadable chain keeps the
    // send's own failure.
    const canceledElsewhere = async (sendError: Error) => {
      if (signature !== null && !isDefiniteSubmissionError(sendError)) return false;
      try {
        return isCanceled(await readDelegation("finalized"));
      } catch (readError) {
        getLogger().warn(
          {
            error: readError instanceof Error ? readError.message : String(readError),
            recurring_payment_id: claimed.id,
            attempt_id: attempt.id,
          },
          "Recurring payment cancel could not read its delegation after a failed send"
        );
        return false;
      }
    };
    const lifecycleStep = {
      env: input.env,
      organizationId: input.organizationId,
      projectId: input.projectId,
      lease,
      rows: [{ slot: { row: "lifecycle_attempt", column: "signature" }, id: attempt.id }],
    } as const satisfies SubscriptionStep;
    let onChainDelegation: MaybeAccount<SubscriptionDelegation> | null = null;
    if (resumedAtSubmit) {
      const step = await readRecurringPaymentStep({
        rpc,
        read: readDelegation,
        landed: isCanceled,
        savedSend: savedStepSend(signature, attempt.last_valid_block_height),
        step: lifecycleStep,
        failureMessage: CANCEL_FAILED_MESSAGE,
        logContext: {
          recurring_payment_id: claimed.id,
          attempt_id: attempt.id,
          step: "cancel",
        },
      });
      if (step.kind === "landed") {
        confirmedOnChain = true;
        return await finalizeCancelAndReleaseAuthority({
          env: input.env,
          organizationId: input.organizationId,
          projectId: input.projectId,
          recurringPayment: claimed,
          subscription,
          attempt,
          signature,
          sourceWallet: input.sourceWallet,
          tokenMint,
          releaseAuthority: input.releaseAuthority,
          lease,
        });
      }
      onChainDelegation = step.account;
      signature = null;
    }

    const delegation = await delegationToCancel(endsNow, onChainDelegation, readDelegation);

    const custody = new CustodyRuntimeTargets(getDb(input.env), input.env);
    const sourceSigner = await custody.signer<"recurring_payments">(
      {
        organizationId: input.organizationId,
        projectId: input.projectId,
        custodyWalletId: input.sourceWallet.id,
      },
      CANCEL_MOVEMENT
    );
    if (sourceSigner.address !== input.sourceWallet.publicKey) {
      throw badRequest("Resolved signing wallet does not match source wallet");
    }

    currentStage = "submit";
    await recurringRepo.updateLifecycleAttempt({
      attemptId: attempt.id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      stage: currentStage,
      updatedAt: new Date().toISOString(),
    });

    const instruction = await cancelInstruction({
      delegation,
      signer: sourceSigner,
      planPda,
      subscriptionPda,
    });

    try {
      signature = await sendSubscriptionInstructions({
        movement: CANCEL_MOVEMENT,
        env: input.env,
        organizationId: input.organizationId,
        projectId: input.projectId,
        sourceWallet: input.sourceWallet,
        sourceSigner,
        instructions: [instruction],
        submissionStore: createSubscriptionStepStore({
          ...lifecycleStep,
          save: async (send, tx) => {
            const updatedAttempt = await createPostgresPaymentRecurringPaymentsRepository(
              tx
            ).updateLifecycleAttempt({
              attemptId: attempt.id,
              organizationId: input.organizationId,
              projectId: input.projectId,
              stage: currentStage,
              signature: send.signature,
              lastValidBlockHeight: send.lastValidBlockHeight,
              error: null,
              updatedAt: new Date().toISOString(),
            });
            if (updatedAttempt === null) {
              throw conflict("Recurring payment lifecycle attempt changed concurrently");
            }
            attempt = updatedAttempt;
            signature = send.signature;
          },
        }),
      });

      await confirmSubscriptionSignature(signature, CANCEL_FAILED_MESSAGE);
    } catch (sendError) {
      if (!(sendError instanceof Error) || !(await canceledElsewhere(sendError))) throw sendError;
      signature = null;
    }
    confirmedOnChain = true;

    return finalizeCancelAndReleaseAuthority({
      env: input.env,
      organizationId: input.organizationId,
      projectId: input.projectId,
      recurringPayment: claimed,
      subscription,
      attempt,
      signature,
      sourceWallet: input.sourceWallet,
      tokenMint,
      releaseAuthority: input.releaseAuthority,
      lease,
    });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    getLogger().error(
      {
        err: error,
        organization_id: input.organizationId,
        project_id: input.projectId,
        recurring_payment_id: claimed.id,
        attempt_id: attempt.id,
      },
      "Recurring payment lifecycle operation failed"
    );
    const failedAt = new Date().toISOString();
    // Failed on chain, or refused at preflight (its saved signature already cleared).
    const definitelyFailed = isDefiniteSubmissionError(error);

    // Once the operation is on chain, or may be, a failure only leaves the attempt to finish.
    if (
      (signature || confirmedOnChain || error instanceof ResumedStepUnsettledError) &&
      !definitelyFailed
    ) {
      await preserveRecoverableLifecycleAttempt({
        env: input.env,
        lease,
        attempt,
        organizationId: input.organizationId,
        projectId: input.projectId,
        recurringPaymentId: claimed.id,
        stage: currentStage,
        signature,
        error,
        failedAt,
        confirmedOnChain,
      });
      throw error;
    }

    try {
      await recordCancelFailure({
        env: input.env,
        attempt,
        claimedUpdatedAt: claimed.updated_at,
        organizationId: input.organizationId,
        projectId: input.projectId,
        stage: currentStage,
        error,
        failedAt,
        lease,
      });
    } catch (resetError) {
      getLogger().error(
        {
          error: resetError instanceof Error ? resetError.message : String(resetError),
          operation: "cancel",
          recurring_payment_id: claimed.id,
        },
        "Failed to journal/reset recurring payment lifecycle after failure"
      );
    }

    throw error;
  }
}

export async function cancelRecurringPayment(input: {
  env: Env;
  organizationId: string;
  projectId: string;
  sourceWallet: CustodyWallet;
  recurringPayment: PaymentRecurringPaymentRow;
  /** The request's Idempotency-Key, written on the attempt; null for the cron. */
  idempotencyKey: string | null;
  releaseAuthority: CancelAuthorityRelease;
}): Promise<PaymentRecurringPaymentRow> {
  if (isPendingActivationRecurringPaymentStatus(input.recurringPayment.status)) {
    return cancelPendingRecurringPayment(input);
  }
  return runRecurringPaymentCancel(input);
}

/**
 * Cancels a schedule that never went on chain. The status change and a
 * confirmed cancel attempt carrying the request's key commit together, so a
 * retry of the same request is answered from the attempt (HOO-1918).
 */
async function cancelPendingRecurringPayment(input: {
  env: Env;
  organizationId: string;
  projectId: string;
  recurringPayment: PaymentRecurringPaymentRow;
  idempotencyKey: string | null;
}): Promise<PaymentRecurringPaymentRow> {
  const canceledAt = new Date().toISOString();
  return getDb(input.env).transaction(async (tx) => {
    const recurringRepo = createPostgresPaymentRecurringPaymentsRepository(tx);
    const updated = await recurringRepo.updateRecurringPaymentLifecycle({
      recurringPaymentId: input.recurringPayment.id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      status: "canceled",
      expectedStatus: "pending_activation",
      updatedAt: canceledAt,
    });
    if (!updated) {
      throw conflict("Recurring payment status changed before it could be canceled");
    }
    const attempt = await recurringRepo.createLifecycleAttempt({
      id: newLifecycleAttemptId(),
      organizationId: input.organizationId,
      projectId: input.projectId,
      recurringPaymentId: input.recurringPayment.id,
      operation: "cancel",
      status: "confirmed",
      stage: "finalize",
      signature: null,
      error: null,
      metadata: {},
      createdAt: canceledAt,
      updatedAt: canceledAt,
      idempotencyKey: input.idempotencyKey,
    });
    if (!attempt) {
      throw internalError("Failed to journal recurring payment cancellation");
    }
    return updated;
  });
}

/**
 * The due date a resumed schedule collects next: its paused one while that period is still open,
 * or the first boundary after now once it has passed, since an elapsed period is never caught up.
 *
 * @param dueAt - The due date the schedule paused at.
 * @param periodHours - The schedule's period.
 * @param now - Resume time.
 * @returns The due date to resume at.
 */
function resumedCollectionDueAt(dueAt: string, periodHours: number, now: Date): string {
  return new Date(nextRecurringPaymentCollectionDueAt(dueAt, periodHours)).getTime() > now.getTime()
    ? dueAt
    : firstRecurringPaymentDueAfter(dueAt, periodHours, now);
}

/**
 * Resumes a schedule SDP paused after its collections kept failing (HOO-2340). Its delegation is
 * still on chain, so nothing is signed: one transaction moves it `paused` to `active` under
 * compare-and-set, records who resumed it as its activator, moves an elapsed due date to the next
 * boundary, and writes a confirmed resume attempt carrying the request's key. Resume starts money
 * movement again, so token terms, the wallet's runtime permission and money admission (HOO-1955)
 * all run before anything is written, and the resuming key is re-read under lock (HOO-2099).
 * The collection failures counted toward the next pause start again from here.
 *
 * @param input.env - Runtime environment.
 * @param input.organizationId - Tenant organization.
 * @param input.projectId - Tenant project.
 * @param input.sourceWallet - The schedule's custody wallet.
 * @param input.recurringPayment - The schedule as read.
 * @param input.admitStart - Money admission for `recurring.resume`.
 * @param input.idempotencyKey - The request's key, written on the resume attempt.
 * @returns The resumed recurring payment.
 */
export async function resumeRecurringPayment(input: {
  env: Env;
  organizationId: string;
  projectId: string;
  sourceWallet: CustodyWallet;
  recurringPayment: PaymentRecurringPaymentRow;
  admitStart: () => Promise<void>;
  idempotencyKey: string | null;
}): Promise<PaymentRecurringPaymentRow> {
  const { recurringPayment } = input;
  assertAutomatedWallet(input.sourceWallet);
  assertRecurringPaymentSourceWallet(recurringPayment, input.sourceWallet);
  if (recurringPayment.status === RECURRING_PAYMENT_LIFECYCLE_TRANSITIONS.resume.finalStatus) {
    return answerFinalLifecycle({
      ...input,
      operation: "resume",
      recurringRepo: createPaymentRecurringPaymentsRepository(input.env, createTenantScope(input)),
    });
  }
  if (!isRecurringPaymentLifecycleClaimableStatus("resume", recurringPayment.status)) {
    throw conflict("Recurring payment cannot be resumed from this status");
  }
  const subscriptionId = recurringPayment.subscription_id;
  const currentDueAt = recurringPayment.next_collection_due_at;
  if (subscriptionId === null || currentDueAt === null) {
    throw conflict("Recurring payment is missing subscription records");
  }

  // An archived recipient never comes back on this schedule: say what to do
  // rather than 404 on the counterparty the caller never named (HOO-2634).
  // Neither does an account whose address changed: the schedule pays only the
  // address it recorded, so resuming would only pause again at collection.
  let resolvedAddress: string;
  try {
    ({ destinationAddress: resolvedAddress } = await resolveSolanaCounterpartyAccount({
      env: input.env,
      organizationId: input.organizationId,
      projectId: input.projectId,
      counterpartyId: recurringPayment.counterparty_id,
      counterpartyAccountId: recurringPayment.counterparty_account_id,
    }));
  } catch (error) {
    if (error instanceof AppError && error.code === "NOT_FOUND") throw recipientUnavailable();
    throw error;
  }
  if (resolvedAddress !== recurringPayment.destination_address) throw recipientUnavailable();
  await assertRecurringPaymentTerms({
    token: recurringPayment.token,
    amount: recurringPayment.amount,
    organizationId: input.organizationId,
    projectId: input.projectId,
    env: input.env,
  });
  // Resume signs nothing itself, but re-enables collections that require a synchronous signer.
  const wallet = {
    organizationId: input.organizationId,
    projectId: input.projectId,
    custodyWalletId: input.sourceWallet.id,
  };
  await assertSynchronousCustodyWallet(input.env, wallet);
  await new CustodyRuntimeTargets(getDb(input.env), input.env).admitRuntimeExecution(wallet);
  await input.admitStart();

  const activatedBy = currentMandateActivator();
  const now = new Date();
  const resumedAt = now.toISOString();
  const nextDueAt = resumedCollectionDueAt(currentDueAt, recurringPayment.period_hours, now);
  const resumed = await getDb(input.env).transaction(async (tx) => {
    await lockLiveActivatingKey(tx, {
      activator: activatedBy,
      organizationId: input.organizationId,
      projectId: input.projectId,
      movement: "recurring.resume",
      recurringPaymentId: recurringPayment.id,
      custodyWalletIds: [input.sourceWallet.id],
    });
    await refuseWhileSubscriptionAuthorityRevokes(tx, {
      projectId: input.projectId,
      custodyWalletIds: [input.sourceWallet.id],
    });
    const recurringRepo = createPostgresPaymentRecurringPaymentsRepository(tx);
    const resumedRow = await recurringRepo.resumePausedRecurringPayment({
      recurringPaymentId: recurringPayment.id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      expectedUpdatedAt: recurringPayment.updated_at,
      currentCollectionDueAt: currentDueAt,
      nextCollectionDueAt: nextDueAt,
      activatedBy,
      updatedAt: resumedAt,
    });
    if (!resumedRow) {
      throw conflict("Recurring payment changed before it could be resumed");
    }
    const subscription = await createPostgresPaymentSubscriptionsRepository(tx).updateSubscription({
      subscriptionId,
      organizationId: input.organizationId,
      projectId: input.projectId,
      nextCollectionDueAt: nextDueAt,
      expectedNextCollectionDueAt: currentDueAt,
      expectedStatus: "active",
      updatedAt: resumedAt,
    });
    if (!subscription) {
      throw conflict("Subscription changed before the recurring payment could be resumed");
    }
    const attempt = await recurringRepo.createLifecycleAttempt({
      id: newLifecycleAttemptId(),
      organizationId: input.organizationId,
      projectId: input.projectId,
      recurringPaymentId: recurringPayment.id,
      operation: "resume",
      status: "confirmed",
      stage: "finalize",
      signature: null,
      error: null,
      metadata: {},
      createdAt: resumedAt,
      updatedAt: resumedAt,
      idempotencyKey: input.idempotencyKey,
    });
    if (!attempt) {
      throw internalError("Failed to journal recurring payment resume");
    }
    return resumedRow;
  });
  logEvent("info", {
    event: "sdp_recurring_payment_resumed",
    organization_id: input.organizationId,
    project_id: input.projectId,
    recurring_payment_id: recurringPayment.id,
    subscription_id: subscriptionId,
    paused_reason: recurringPayment.paused_reason,
    next_collection_due_at: nextDueAt,
  });
  return resumed;
}

import { createClusterRpc } from "@sdp/rpc/factory";
import { assertValidAddress } from "@sdp/solana/address";
import { RECURRING_PAYMENT_COLLECTION_CONFIG } from "@sdp/types/payments";
import { createNoopSigner } from "@solana/kit";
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
import type {
  PaymentSubscriptionCollectionAttemptRow,
  PaymentSubscriptionPlanRow,
  PaymentSubscriptionRow,
  PaymentSubscriptionsRepository,
} from "@/db/repositories/payment-subscriptions.repository";
import { AppError, conflict } from "@/lib/errors";
import { MoneyMovementRefusedError } from "@/lib/money-admission";
import { isCustodySigningDeadline } from "@/services/custody/signing/signing-timeout";
import {
  confirmSubscriptionSignature,
  derivePlanAddresses,
  resolvePlanRuntime,
  sendCustodySignedSubscriptionInstructions,
} from "@/services/payments/recurring-payments/shared";
import { createOrgSignerForCustodyWallet } from "@/services/solana/signer";
import {
  createSponsorshipFeePayment,
  resolveProjectSponsorshipScope,
} from "@/services/sponsorship.service";
import type { CustodyWallet } from "@/services/stores/custody-config.store";
import type { Env } from "@/types/env";
import { tenantOf } from "./authorization";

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

const PERIOD_UNITS = 3600n;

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
 * before anything is signed and carries the send's signature before it leaves.
 *
 * @param input.admitStart - Money admission for this collection, run before the signer is asked.
 * @returns What happened, with the subscription and its attempt as written.
 */
export async function collectDirectSubscription(input: {
  env: Env;
  repo: PaymentSubscriptionsRepository;
  subscription: PaymentSubscriptionRow;
  plan: PaymentSubscriptionPlanRow;
  pullerWallet: CustodyWallet;
  trigger: "manual" | "automated";
  initiatedByKeyId: string | null;
  idempotencyKey: string | null;
  admitStart: () => Promise<void>;
}): Promise<DirectCollectionResult> {
  const { env, repo, plan, pullerWallet } = input;
  let subscription = input.subscription;
  if (subscription.status !== "active" && subscription.status !== "canceling") {
    throw conflict("Only an active or canceling subscription can be collected");
  }
  if (plan.status !== "active" || plan.destination_address === null) {
    throw conflict("The subscription's plan must be active");
  }
  if (plan.puller_custody_wallet_id !== pullerWallet.id) {
    throw conflict("The collecting wallet is not the plan's collector");
  }
  const { planPda } = await derivePlanAddresses(plan);
  const subscriber = assertValidAddress(subscription.subscriber_address, "subscriberAddress");
  const destination = assertValidAddress(plan.destination_address, "destinationAddress");
  const [subscriptionPda] = await findSubscriptionDelegationPda({ planPda, subscriber });
  const rpc = createClusterRpc();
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
  const nextDue = iso(period.endTs);
  if (period.isAnchorPeriod && amountPulledInPeriod >= amountBaseUnits) {
    subscription = await moveDue(repo, subscription, {
      currentPeriodStartAt: iso(period.startTs),
      nextCollectionDueAt: nextDue,
    });
    return { outcome: "already_collected", subscription, attempt: null };
  }

  const dueAt = iso(period.startTs);
  const now = new Date().toISOString();
  const attempt = await repo.createCollectionAttempt({
    id: `psca_${crypto.randomUUID()}`,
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
    const skipped = await repo.updateCollectionAttempt({
      ...attemptKey,
      status: "skipped",
      error: error.message,
      updatedAt: new Date().toISOString(),
    });
    subscription = await moveDue(repo, subscription, {
      currentPeriodStartAt: dueAt,
      nextCollectionDueAt: nextDue,
    });
    return { outcome: "skipped", subscription, attempt: skipped ?? attempt };
  }

  try {
    const signer = await createOrgSignerForCustodyWallet<"subscriptions">(
      env,
      subscription.organization_id,
      subscription.project_id,
      pullerWallet.id,
      "subscriptions.collect"
    );
    if (signer.address !== pullerWallet.publicKey) {
      throw conflict("The collecting wallet's signer does not match its address");
    }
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
    const feePayer = await createSponsorshipFeePayment<"subscriptions">(
      env,
      await resolveProjectSponsorshipScope(env, {
        ...tenantOf(subscription),
        actor: { type: "wallet", id: pullerWallet.walletId },
      }),
      "subscriptions.collect",
      { custodyWalletId: pullerWallet.id }
    ).getFeePayer();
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
        persistSigned: async ({ signature: sent }) => {
          const saved = await repo.updateCollectionAttempt({
            ...attemptKey,
            signature: sent,
            updatedAt: new Date().toISOString(),
          });
          if (!saved) throw conflict("The collection attempt changed concurrently");
        },
        markStarted: async () => {},
        hasStarted: async () => false,
        clearSigned: async () => {
          await repo.updateCollectionAttempt({
            ...attemptKey,
            signature: null,
            updatedAt: new Date().toISOString(),
          });
        },
      },
    });
    await confirmSubscriptionSignature(signature, "The collection failed on chain");
    const confirmed = await repo.updateCollectionAttempt({
      ...attemptKey,
      status: "confirmed",
      signature,
      updatedAt: new Date().toISOString(),
    });
    subscription = await moveDue(repo, subscription, {
      currentPeriodStartAt: dueAt,
      nextCollectionDueAt: nextDue,
    });
    return { outcome: "collected", subscription, attempt: confirmed ?? attempt };
  } catch (error) {
    const failed = await repo.updateCollectionAttempt({
      ...attemptKey,
      status: "failed",
      error:
        error instanceof AppError
          ? error.message
          : isCustodySigningDeadline(error)
            ? "The puller's custody provider did not sign in time"
            : "The collection failed",
      updatedAt: new Date().toISOString(),
    });
    subscription = await recordFailure(repo, subscription, error);
    return { outcome: "failed", subscription, attempt: failed ?? attempt };
  }
}

/** Advances the due time, compare-and-swap on the one this run read, and resets the failures. */
async function moveDue(
  repo: PaymentSubscriptionsRepository,
  subscription: PaymentSubscriptionRow,
  next: { currentPeriodStartAt: string; nextCollectionDueAt: string }
): Promise<PaymentSubscriptionRow> {
  const moved = await repo.updateSubscription({
    subscriptionId: subscription.id,
    ...tenantOf(subscription),
    ...next,
    failedCollectionAttempts: 0,
    expectedNextCollectionDueAt: subscription.next_collection_due_at,
    updatedAt: new Date().toISOString(),
  });
  return moved ?? subscription;
}

/**
 * Counts a failed period. A custody policy refusal pauses the subscription at once. The limit
 * pauses it with `custody_approval_required` when this failure was the puller's custody not signing
 * in time (it is waiting for a person, which the puller's standing rule should make unnecessary),
 * and with `failed_attempts` otherwise.
 */
async function recordFailure(
  repo: PaymentSubscriptionsRepository,
  subscription: PaymentSubscriptionRow,
  error: unknown
): Promise<PaymentSubscriptionRow> {
  const failures = subscription.failed_collection_attempts + 1;
  const policyRefused = error instanceof AppError && error.code === "CUSTODY_POLICY_REFUSED";
  const pause =
    policyRefused || failures >= RECURRING_PAYMENT_COLLECTION_CONFIG.maxFailedAttemptsBeforePause;
  const updated = await repo.updateSubscription({
    subscriptionId: subscription.id,
    ...tenantOf(subscription),
    failedCollectionAttempts: failures,
    ...(pause
      ? {
          status: "paused" as const,
          pausedReason: policyRefused
            ? ("custody_policy_refused" as const)
            : isCustodySigningDeadline(error)
              ? ("custody_approval_required" as const)
              : ("failed_attempts" as const),
        }
      : {}),
    expectedStatus: subscription.status,
    updatedAt: new Date().toISOString(),
  });
  return updated ?? subscription;
}

import { createClusterRpc } from "@sdp/rpc/factory";
import { getSignatureStatuses, type SolanaRpc } from "@sdp/rpc/solana";
import { assertValidAddress } from "@sdp/solana/address";
import { isRunningPaymentSubscriptionStatus } from "@sdp/types/payments";
import { type Address, createNoopSigner, type MaybeAccount, signature } from "@solana/kit";
import {
  fetchMaybeSubscriptionDelegation,
  findSubscriptionDelegationPda,
  getCancelSubscriptionOverlayInstructionAsync,
  getResumeSubscriptionOverlayInstructionAsync,
  type SubscriptionDelegation,
} from "@solana/subscriptions";
import type {
  PaymentSubscriptionPlanRow,
  PaymentSubscriptionRow,
  PaymentSubscriptionsRepository,
} from "@/db/repositories/payment-subscriptions.repository";
import { conflict } from "@/lib/errors";
import {
  derivePlanAddresses,
  resolvePlanRuntime,
} from "@/services/payments/recurring-payments/shared";
import type { Env } from "@/types/env";
import {
  answerLiveBuild,
  type PreparedSubscriptionOperation,
  settleSubscriptionAuthorization,
  sponsorFeePayer,
  storeBuild,
  tenantOf,
} from "./authorization";

async function delegationAddress(
  subscription: PaymentSubscriptionRow,
  plan: PaymentSubscriptionPlanRow
): Promise<{ planPda: Address; subscriptionPda: Address; subscriber: Address }> {
  const { planPda } = await derivePlanAddresses(plan);
  const subscriber = assertValidAddress(subscription.subscriber_address, "subscriberAddress");
  const [subscriptionPda] = await findSubscriptionDelegationPda({ planPda, subscriber });
  return { planPda, subscriptionPda, subscriber };
}

/**
 * Builds the subscriber's cancel (PRO-2493). The program ends the delegation at the end of the
 * current period: SDP may still collect until then, and the subscriber may resume until then.
 *
 * @throws AppError `CONFLICT` unless the subscription is `active` or `paused` and not canceled on
 *   chain already.
 */
export async function buildSubscriptionCancel(input: {
  env: Env;
  repo: PaymentSubscriptionsRepository;
  subscription: PaymentSubscriptionRow;
  plan: PaymentSubscriptionPlanRow;
  createdBy: string | null;
  initiatedByKeyId: string | null;
}): Promise<PreparedSubscriptionOperation> {
  const { env, repo, subscription, plan } = input;
  if (subscription.status !== "active" && subscription.status !== "paused") {
    throw conflict("Only an active or paused subscription can be canceled by its subscriber");
  }
  const rpc = createClusterRpc();
  const live = await answerLiveBuild(repo, rpc, subscription, "cancel");
  if (live) return { subscription, transaction: live };
  const { planPda, subscriptionPda, subscriber } = await delegationAddress(subscription, plan);
  const delegation = await fetchMaybeSubscriptionDelegation(rpc, subscriptionPda, {
    commitment: "confirmed",
  });
  if (!delegation.exists || delegation.data.expiresAtTs !== 0n) {
    throw conflict("The subscription is already canceled on chain");
  }
  const feePayer = await sponsorFeePayer(env, subscription);
  return storeBuild({
    repo,
    subscription,
    operation: "cancel",
    feePayer,
    instructions: [
      await getCancelSubscriptionOverlayInstructionAsync({
        planPda,
        subscriber: createNoopSigner(subscriber),
        subscriptionPda,
      }),
    ],
    createdBy: input.createdBy,
    initiatedByKeyId: input.initiatedByKeyId,
  });
}

/**
 * Builds the subscriber's resume of a cancel that has not taken effect yet. After the period
 * ends the program refuses a resume, and the subscriber cannot subscribe to the plan again.
 *
 * @throws AppError `CONFLICT` unless the subscription is `canceling` and its cancel is still
 *   ahead.
 */
export async function buildSubscriptionResume(input: {
  env: Env;
  repo: PaymentSubscriptionsRepository;
  subscription: PaymentSubscriptionRow;
  plan: PaymentSubscriptionPlanRow;
  createdBy: string | null;
  initiatedByKeyId: string | null;
}): Promise<PreparedSubscriptionOperation> {
  const { env, repo, subscription, plan } = input;
  if (subscription.status !== "canceling") {
    throw conflict("Only a subscription that is canceling can be resumed");
  }
  if (plan.status !== "active") {
    throw conflict("The subscription's plan must be active");
  }
  const rpc = createClusterRpc();
  const live = await answerLiveBuild(repo, rpc, subscription, "resume");
  if (live) return { subscription, transaction: live };
  const { planPda, subscriptionPda, subscriber } = await delegationAddress(subscription, plan);
  const delegation = await fetchMaybeSubscriptionDelegation(rpc, subscriptionPda, {
    commitment: "confirmed",
  });
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (
    !delegation.exists ||
    delegation.data.expiresAtTs === 0n ||
    delegation.data.expiresAtTs <= now
  ) {
    throw conflict("The subscription's cancel already took effect; it cannot be resumed");
  }
  const { mint } = await resolvePlanRuntime(plan);
  const feePayer = await sponsorFeePayer(env, subscription);
  return storeBuild({
    repo,
    subscription,
    operation: "resume",
    feePayer,
    instructions: [
      await getResumeSubscriptionOverlayInstructionAsync({
        expectedExpiresAtTs: delegation.data.expiresAtTs,
        planPda,
        subscriber: createNoopSigner(subscriber),
        subscriptionPda,
        tokenMint: mint,
      }),
    ],
    createdBy: input.createdBy,
    initiatedByKeyId: input.initiatedByKeyId,
  });
}

/**
 * The merchant stops a subscription (PRO-2493). The delegation stays on chain, but SDP is the
 * plan's only puller, so once the row is `canceled` nothing collects from it again.
 *
 * @returns The subscription, `canceled`. An already canceled one answers as it is.
 * @throws AppError `CONFLICT` for an expired subscription or a concurrent change.
 */
export async function cancelSubscriptionForMerchant(input: {
  repo: PaymentSubscriptionsRepository;
  subscription: PaymentSubscriptionRow;
}): Promise<PaymentSubscriptionRow> {
  const { repo, subscription } = input;
  if (subscription.status === "canceled") return subscription;
  if (subscription.status === "expired") {
    throw conflict("An expired subscription cannot be canceled");
  }
  const now = new Date().toISOString();
  // One statement: the subscription and its unsubmitted builds end together or not at all.
  const canceled = await repo.cancelSubscriptionForMerchant({
    subscriptionId: subscription.id,
    ...tenantOf(subscription),
    expectedStatus: subscription.status,
    canceledAt: now,
  });
  if (!canceled) throw conflict("Subscription changed concurrently");
  return canceled;
}

/**
 * What the chain says a direct subscription's status is: no delegation, or one past its
 * `expiresAtTs`, is `canceled`; one with a future `expiresAtTs` is `canceling`; one with none is
 * running. SDP's own `paused` holds until the merchant unpauses it or the subscription ends: a
 * subscriber's cancel only records its end (`endsAt`) until it takes effect.
 */
export function statusFromDelegation(
  delegation: MaybeAccount<SubscriptionDelegation>,
  current: PaymentSubscriptionRow["status"],
  nowSeconds: bigint
): { status: PaymentSubscriptionRow["status"]; endsAt: bigint | null } {
  if (!delegation.exists) return { status: "canceled", endsAt: null };
  const { expiresAtTs } = delegation.data;
  if (expiresAtTs !== 0n && expiresAtTs <= nowSeconds) {
    return { status: "canceled", endsAt: expiresAtTs };
  }
  const endsAt = expiresAtTs === 0n ? null : expiresAtTs;
  if (current === "paused") return { status: "paused", endsAt };
  return { status: endsAt === null ? "active" : "canceling", endsAt };
}

/**
 * Re-reads a delegation an earlier read found absent, from a node at least as far as the slot the
 * subscription's authorization landed in: a lagging node can answer "no account" for a delegation
 * that is live. Null when that slot is unknown (no saved authorization, or no node that has it);
 * a node behind it throws, and the caller retries on its next run.
 */
async function readDelegationPastAuthorization(
  rpc: SolanaRpc,
  subscription: PaymentSubscriptionRow,
  subscriptionPda: Address
): Promise<MaybeAccount<SubscriptionDelegation> | null> {
  if (subscription.authorization_signature === null) return null;
  const [landed] = await getSignatureStatuses(
    rpc,
    [signature(subscription.authorization_signature)],
    { searchTransactionHistory: true }
  );
  if (!landed) return null;
  return fetchMaybeSubscriptionDelegation(rpc, subscriptionPda, {
    commitment: "confirmed",
    minContextSlot: landed.slot,
  });
}

/**
 * Brings one direct subscription in line with its delegation on chain: a pending one is settled
 * by the activation rule; a running one picks up a cancel, a resume or an end that happened
 * outside SDP, from the subscriber's wallet or a lapsed period. A subscription SDP canceled for
 * the merchant is never reopened.
 *
 * @param input.delegation - The delegation when the caller already read it (a batch).
 * @returns The subscription as written.
 */
export async function reconcileDirectSubscription(input: {
  repo: PaymentSubscriptionsRepository;
  rpc: SolanaRpc;
  subscription: PaymentSubscriptionRow;
  plan: PaymentSubscriptionPlanRow;
  delegation?: MaybeAccount<SubscriptionDelegation>;
}): Promise<PaymentSubscriptionRow> {
  const { repo, rpc, subscription, plan } = input;
  const now = new Date();
  if (subscription.status === "pending_authorization") {
    return settleSubscriptionAuthorization({
      repo,
      rpc,
      subscription,
      plan,
      authorizationSignature: null,
    });
  }
  if (!isRunningPaymentSubscriptionStatus(subscription.status)) {
    return subscription;
  }
  const { subscriptionPda } = await delegationAddress(subscription, plan);
  let delegation =
    input.delegation ??
    (await fetchMaybeSubscriptionDelegation(rpc, subscriptionPda, { commitment: "confirmed" }));
  if (!delegation.exists) {
    const confirmed = await readDelegationPastAuthorization(rpc, subscription, subscriptionPda);
    // No chain evidence recent enough to prove the absence: leave it for the next run.
    if (confirmed === null) return subscription;
    delegation = confirmed;
  }
  const { status, endsAt } = statusFromDelegation(
    delegation,
    subscription.status,
    BigInt(Math.floor(now.getTime() / 1000))
  );
  const endsAtIso = endsAt === null ? null : new Date(Number(endsAt) * 1000).toISOString();
  const updated = await repo.updateSubscription({
    subscriptionId: subscription.id,
    ...tenantOf(subscription),
    status,
    cancelAt: status === "canceled" ? subscription.cancel_at : endsAtIso,
    canceledAt: status === "canceled" ? (endsAtIso ?? now.toISOString()) : null,
    nextCollectionDueAt: status === "canceled" ? null : undefined,
    lastReconciledAt: now.toISOString(),
    expectedStatus: subscription.status,
    updatedAt: now.toISOString(),
  });
  return updated ?? subscription;
}

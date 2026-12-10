import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import { getChainHeight, type SolanaRpc } from "@sdp/rpc/solana";
import { assertValidAddress } from "@sdp/solana/address";
import {
  isRunningPaymentSubscriptionStatus,
  PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_IN_FLIGHT_STATUSES,
} from "@sdp/types/payments";
import type { Signature } from "@solana/kit";
import {
  fetchAllMaybeSubscriptionDelegation,
  findSubscriptionDelegationPda,
} from "@solana/subscriptions";
import { getDb } from "@/db/client";
import type {
  PaymentSubscriptionPlanRow,
  PaymentSubscriptionPreparedTransactionRow,
  PaymentSubscriptionRow,
  PaymentSubscriptionsRepository,
} from "@/db/repositories/payment-subscriptions.repository";
import { createPostgresPaymentSubscriptionsRepository } from "@/db/repositories/payment-subscriptions.repository.postgres";
import { logEvent } from "@/runtime/money-path-events";
import { derivePlanAddresses, readSavedSend } from "@/services/payments/recurring-payments/shared";
import {
  isAuthorizationPastTimeout,
  preparedTransactionFinish,
  returnTimedOutAuthorization,
} from "@/services/payments/subscriptions/authorization";
import {
  reconcileDirectSubscription,
  stampReconciled,
} from "@/services/payments/subscriptions/lifecycle";
import {
  ACTIVATION_CLAIM_TTL_MS,
  recoverStaleActivation,
} from "@/services/payments/subscriptions/plan-activation";
import type { Env } from "@/types/env";

/** Rows per run: a run reads each batch's delegations in one `getMultipleAccounts`. */
const SUBMITTED_BATCH = 50;
const SUBSCRIPTION_BATCH = 100;
const STALE_BATCH = 50;

export interface ReconcileSubscriptionsResult {
  /** Plans an activation left `activating` that this run moved on. */
  plansRecovered: number;
  /** `submitting` builds whose submit died, expired once their blockhash passed. */
  expired: number;
  confirmed: number;
  failed: number;
  rebroadcast: number;
  /** `authorizing` subscriptions returned to `pending_authorization` past their timeout. */
  authorizationsTimedOut: number;
  reconciled: number;
  errors: number;
}

/**
 * Finishes direct subscriptions' submitted transactions and reads their delegations
 * (PRO-2493), for the open cluster scope's environment. It signs nothing: a rebroadcast resends
 * bytes the subscriber and the sponsor already signed, so it runs wherever rows exist, the
 * module's channel aside.
 *
 * 1. A plan an activation left `activating` past its claim is released to `draft`; one left
 *    `activation_sent` is made `active` from its plan account, or returned to `draft` once its
 *    send provably never landed or its plan account cannot be adopted.
 * 2. A build a submit left `submitting` past its claim is expired once its blockhash passed;
 *    nothing was broadcast from it, since a submit saves the signed bytes first.
 * 3. A submitted transaction that confirmed or failed is recorded, and its subscription is
 *    reconciled at once (a failed authorize returns it to `pending_authorization`); one still
 *    inside its blockhash window is rebroadcast; one past it with no status never landed and is
 *    recorded failed. An authorize with no verdict past `authorizing`'s timeout returns its
 *    subscription to `pending_authorization`, and the build is still read.
 * 4. Subscriptions whose delegation may have changed on chain (a cancel, a resume or an end from
 *    the subscriber's wallet) are read in batches, least recently read first.
 *
 * @param env - Runtime environment.
 * @returns Counts for this run.
 */
export async function reconcileSubscriptions(env: Env): Promise<ReconcileSubscriptionsResult> {
  const result: ReconcileSubscriptionsResult = {
    plansRecovered: 0,
    expired: 0,
    confirmed: 0,
    failed: 0,
    rebroadcast: 0,
    authorizationsTimedOut: 0,
    reconciled: 0,
    errors: 0,
  };
  const { environment } = currentClusterScope();
  const repo = createPostgresPaymentSubscriptionsRepository(getDb(env));
  // Built only when a row needs the chain: an environment with none makes no RPC call.
  let clusterRpc: SolanaRpc | null = null;
  const rpcFor = () => {
    clusterRpc ??= createClusterRpc();
    return clusterRpc;
  };
  const plans = new Map<string, Promise<PaymentSubscriptionPlanRow | null>>();
  const planOf = (subscription: PaymentSubscriptionRow) => {
    const key = `${subscription.organization_id}:${subscription.project_id}:${subscription.plan_id}`;
    let plan = plans.get(key);
    if (!plan) {
      plan = repo.getPlanById({
        planId: subscription.plan_id,
        organizationId: subscription.organization_id,
        projectId: subscription.project_id,
      });
      plans.set(key, plan);
    }
    return plan;
  };

  await recoverStaleActivations(repo, rpcFor, environment, result);
  await expireStaleSubmissions(repo, rpcFor, environment, result);

  const submitted = await repo.listSubmittedPreparedTransactions({
    environment,
    limit: SUBMITTED_BATCH,
  });
  // A confirmed authorization's subscription is still authorizing with its address saved, so the
  // pass below settles it in this same run.
  if (submitted.length > 0) {
    await finishSubmitted(repo, rpcFor(), submitted, result);
  }

  const subscriptions = await repo.listReconcilableDirectSubscriptions({
    environment,
    limit: SUBSCRIPTION_BATCH,
  });
  const running = subscriptions.filter((row) => isRunningPaymentSubscriptionStatus(row.status));
  const addresses = await Promise.all(
    running.map(async (row) => {
      const plan = await planOf(row);
      if (!plan) return null;
      const { planPda } = await derivePlanAddresses(plan);
      const [pda] = await findSubscriptionDelegationPda({
        planPda,
        subscriber: assertValidAddress(row.subscriber_address, "subscriberAddress"),
      });
      return pda;
    })
  );
  const present = addresses.filter((entry) => entry !== null);
  const delegations =
    present.length === 0
      ? []
      : await fetchAllMaybeSubscriptionDelegation(rpcFor(), present, { commitment: "confirmed" });
  const byAddress = new Map(delegations.map((entry) => [entry.address, entry]));

  for (const subscription of subscriptions) {
    try {
      const plan = await planOf(subscription);
      if (!plan) continue;
      const index = running.indexOf(subscription);
      const pda = index === -1 ? null : addresses[index];
      // Sequential on purpose: a batch of at most 100 rows, each one guarded write.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop -- bounded batch.
      await reconcileDirectSubscription({
        repo,
        rpc: rpcFor(),
        subscription,
        plan,
        delegation: pda ? byAddress.get(pda) : undefined,
      });
      result.reconciled += 1;
    } catch (error) {
      result.errors += 1;
      logEvent("warn", {
        event: "sdp_api_subscription_reconcile_failed",
        organization_id: subscription.organization_id,
        project_id: subscription.project_id,
        subscription_id: subscription.id,
        reason: error instanceof Error ? error.name : "unknown",
      });
      // A failed read still takes its turn, so one bad row never holds the queue's head.
      await stampReconciled(repo, subscription).catch((stampError: unknown) => {
        logEvent("warn", {
          event: "sdp_api_subscription_reconcile_stamp_failed",
          subscription_id: subscription.id,
          reason: stampError instanceof Error ? stampError.name : "unknown",
        });
      });
    }
  }
  return result;
}

async function finishSubmitted(
  repo: PaymentSubscriptionsRepository,
  rpc: SolanaRpc,
  submitted: PaymentSubscriptionPreparedTransactionRow[],
  result: ReconcileSubscriptionsResult
): Promise<void> {
  for (const row of submitted) {
    const key = {
      id: row.id,
      organizationId: row.organization_id,
      projectId: row.project_id,
      subscriptionId: row.subscription_id,
    };
    const finishedAt = new Date().toISOString();
    try {
      if (row.signature === null) {
        throw new Error(`Submitted build ${row.id} has no signature`);
      }
      // A send is failed only on a final on-chain failure, or once every endpoint, read past
      // its blockhash's expiry at a finalized slot, proves it never landed.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop -- bounded batch.
      const outcome = await readSavedSend(rpc, {
        signature: row.signature as Signature,
        lastValidBlockHeight: BigInt(row.last_valid_block_height),
      });
      const finish = preparedTransactionFinish(outcome, row.operation);
      if (finish !== null) {
        await repo.finishPreparedTransaction({ ...key, ...finish, finishedAt });
        result[finish.status === "confirmed" ? "confirmed" : "failed"] += 1;
        continue;
      }
      if (row.signed_transaction !== null) {
        // A failed send is this row's error below, not a rebroadcast.
        await rpc
          .sendTransaction(row.signed_transaction as never, {
            encoding: "base64",
            skipPreflight: true,
            maxRetries: 0n,
          })
          .send();
        result.rebroadcast += 1;
      }
      // No verdict yet: take a turn at the back of the queue.
      await repo.touchSubmittedPreparedTransaction({ ...key, touchedAt: finishedAt });
    } catch (error) {
      result.errors += 1;
      logEvent("warn", {
        event: "sdp_api_subscription_prepared_transaction_reconcile_failed",
        organization_id: row.organization_id,
        project_id: row.project_id,
        prepared_transaction_id: row.id,
        reason: error instanceof Error ? error.name : "unknown",
      });
      // A failed read still takes its turn, so it never holds the queue's head.
      await repo
        .touchSubmittedPreparedTransaction({ ...key, touchedAt: new Date().toISOString() })
        .catch((touchError: unknown) => {
          logEvent("warn", {
            event: "sdp_api_subscription_prepared_transaction_touch_failed",
            prepared_transaction_id: row.id,
            reason: touchError instanceof Error ? touchError.name : "unknown",
          });
        });
    }
    // Reached with no verdict, including after a failed read or rebroadcast: the build keeps its
    // saved send for later checks, but the subscription stops waiting on it past the timeout.
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- bounded batch.
    await timeOutUnprovenAuthorization(repo, row, new Date(finishedAt), result);
  }
}

/**
 * Returns a subscription still `authorizing` past its timeout to `pending_authorization` while its
 * build has no verdict, so the subscriber can sign again. A failure is logged; the next run retries.
 */
async function timeOutUnprovenAuthorization(
  repo: PaymentSubscriptionsRepository,
  row: PaymentSubscriptionPreparedTransactionRow,
  now: Date,
  result: ReconcileSubscriptionsResult
): Promise<void> {
  if (!isAuthorizationPastTimeout(row, now)) return;
  try {
    const returned = await returnTimedOutAuthorization({
      repo,
      subscription: {
        id: row.subscription_id,
        organization_id: row.organization_id,
        project_id: row.project_id,
      },
      buildId: row.id,
      reason: "send_unproven",
      now,
    });
    if (returned !== null) result.authorizationsTimedOut += 1;
  } catch (error) {
    result.errors += 1;
    logEvent("warn", {
      event: "sdp_api_subscription_authorization_timeout_failed",
      organization_id: row.organization_id,
      project_id: row.project_id,
      prepared_transaction_id: row.id,
      reason: error instanceof Error ? error.name : "unknown",
    });
  }
}

/** Settles plans an activation left `activating` past its claim; see {@link recoverStaleActivation}. */
async function recoverStaleActivations(
  repo: PaymentSubscriptionsRepository,
  rpcFor: () => SolanaRpc,
  environment: string,
  result: ReconcileSubscriptionsResult
): Promise<void> {
  const plans = await repo.listStaleActivatingPlans({
    environment,
    claimedBefore: new Date(Date.now() - ACTIVATION_CLAIM_TTL_MS).toISOString(),
    limit: STALE_BATCH,
  });
  for (const plan of plans) {
    try {
      // react-doctor-disable-next-line react-doctor/async-await-in-loop -- bounded batch.
      const outcome = await recoverStaleActivation({ repo, rpc: rpcFor(), plan });
      if (outcome !== "pending" && outcome !== "changed") result.plansRecovered += 1;
      if (outcome === "pending") await stampRecoveryChecked(repo, plan);
    } catch (error) {
      await stampRecoveryChecked(repo, plan);
      result.errors += 1;
      logEvent("warn", {
        event: "sdp_api_subscription_plan_activation_recovery_failed",
        organization_id: plan.organization_id,
        project_id: plan.project_id,
        plan_id: plan.id,
        reason: error instanceof Error ? error.name : "unknown",
      });
    }
  }
}

/** Sends a plan the chain could not settle this run to the back of the recovery queue. */
async function stampRecoveryChecked(
  repo: PaymentSubscriptionsRepository,
  plan: PaymentSubscriptionPlanRow
): Promise<void> {
  await repo.markPlanActivationRecoveryChecked({
    planId: plan.id,
    organizationId: plan.organization_id,
    projectId: plan.project_id,
    checkedAt: new Date().toISOString(),
  });
}

/**
 * Expires builds a submit left `submitting` past its claim once their blockhash passed. A submit
 * saves the signed bytes (`submitted`) before it broadcasts, so a `submitting` build never left
 * SDP; until its blockhash passes, the next submit of the same bytes takes it over instead.
 */
async function expireStaleSubmissions(
  repo: PaymentSubscriptionsRepository,
  rpcFor: () => SolanaRpc,
  environment: string,
  result: ReconcileSubscriptionsResult
): Promise<void> {
  const stale = await repo.listStaleSubmittingPreparedTransactions({
    environment,
    claimedBefore: new Date(
      Date.now() -
        PAYMENT_SUBSCRIPTION_PREPARED_TRANSACTION_IN_FLIGHT_STATUSES.submitting.staleAfterMs
    ).toISOString(),
    limit: STALE_BATCH,
  });
  if (stale.length === 0) return;
  const { blockHeight } = await getChainHeight(rpcFor(), "confirmed");
  for (const row of stale) {
    if (blockHeight <= BigInt(row.last_valid_block_height)) continue;
    try {
      // react-doctor-disable-next-line react-doctor/async-await-in-loop -- bounded batch.
      const expired = await repo.expirePreparedTransaction({
        id: row.id,
        organizationId: row.organization_id,
        projectId: row.project_id,
        subscriptionId: row.subscription_id,
        updatedAt: new Date().toISOString(),
      });
      if (expired !== null) result.expired += 1;
    } catch (error) {
      result.errors += 1;
      logEvent("warn", {
        event: "sdp_api_subscription_prepared_transaction_expire_failed",
        organization_id: row.organization_id,
        project_id: row.project_id,
        prepared_transaction_id: row.id,
        reason: error instanceof Error ? error.name : "unknown",
      });
    }
  }
}

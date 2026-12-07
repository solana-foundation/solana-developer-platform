import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import type { SolanaRpc } from "@sdp/rpc/solana";
import { assertValidAddress } from "@sdp/solana/address";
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
import { reconcileDirectSubscription } from "@/services/payments/subscriptions/lifecycle";
import type { Env } from "@/types/env";

/** Rows per run: a run reads each batch's delegations in one `getMultipleAccounts`. */
const SUBMITTED_BATCH = 50;
const SUBSCRIPTION_BATCH = 100;

export interface ReconcileSubscriptionsResult {
  confirmed: number;
  failed: number;
  rebroadcast: number;
  reconciled: number;
  errors: number;
}

/**
 * Finishes direct subscriptions' submitted transactions and reads their delegations
 * (PRO-2493), for the open cluster scope's environment. It signs nothing: a rebroadcast resends
 * bytes the subscriber and the sponsor already signed, so it runs wherever rows exist, the
 * module's channel aside.
 *
 * 1. A submitted transaction that confirmed or failed is recorded, and its subscription is
 *    reconciled at once; one still inside its blockhash window is rebroadcast; one past it with
 *    no status never landed and is recorded failed.
 * 2. Subscriptions whose delegation may have changed on chain (a cancel, a resume or an end from
 *    the subscriber's wallet) are read in batches, least recently read first.
 *
 * @param env - Runtime environment.
 * @returns Counts for this run.
 */
export async function reconcileSubscriptions(env: Env): Promise<ReconcileSubscriptionsResult> {
  const result: ReconcileSubscriptionsResult = {
    confirmed: 0,
    failed: 0,
    rebroadcast: 0,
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

  const submitted = await repo.listSubmittedPreparedTransactions({
    environment,
    limit: SUBMITTED_BATCH,
  });
  // A confirmed authorization's subscription is still pending with its address saved, so the
  // pass below settles it in this same run.
  if (submitted.length > 0) {
    await finishSubmitted(repo, rpcFor(), submitted, result);
  }

  const subscriptions = await repo.listReconcilableDirectSubscriptions({
    environment,
    limit: SUBSCRIPTION_BATCH,
  });
  const running = subscriptions.filter((row) => row.status !== "pending_authorization");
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

function stampReconciled(
  repo: PaymentSubscriptionsRepository,
  subscription: PaymentSubscriptionRow
): Promise<PaymentSubscriptionRow | null> {
  const now = new Date().toISOString();
  return repo.updateSubscription({
    subscriptionId: subscription.id,
    organizationId: subscription.organization_id,
    projectId: subscription.project_id,
    lastReconciledAt: now,
    expectedStatus: subscription.status,
    updatedAt: now,
  });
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
      switch (outcome) {
        case "succeeded":
          await repo.finishPreparedTransaction({
            ...key,
            status: "confirmed",
            error: null,
            finishedAt,
          });
          result.confirmed += 1;
          break;
        case "failed":
          await repo.finishPreparedTransaction({
            ...key,
            status: "failed",
            error: "The transaction failed on chain",
            finishedAt,
          });
          result.failed += 1;
          break;
        case "expired":
          await repo.finishPreparedTransaction({
            ...key,
            status: "failed",
            error: "The transaction expired without landing",
            finishedAt,
          });
          result.failed += 1;
          break;
        case "pending":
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
          break;
        default: {
          const exhaustive: never = outcome;
          throw new Error(`Unknown saved send outcome: ${exhaustive}`);
        }
      }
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
  }
}

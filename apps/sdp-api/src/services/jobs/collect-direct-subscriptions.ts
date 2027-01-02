import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import { RECURRING_PAYMENT_COLLECTION_CONFIG } from "@sdp/types/payments";
import { getDb } from "@/db/client";
import type { PaymentSubscriptionRow } from "@/db/repositories/payment-subscriptions.repository";
import { createPostgresPaymentSubscriptionsRepository } from "@/db/repositories/payment-subscriptions.repository.postgres";
import { assertMoneyStartAdmitted } from "@/lib/money-admission";
import { runAsMoneyPrincipal } from "@/lib/money-principal";
import { logEvent } from "@/runtime/money-path-events";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import {
  collectDirectSubscription,
  type DirectCollectionOutcome,
  directCollectionTransaction,
  recoverHeldDirectCollection,
  settleOrphanedDirectCollectionSend,
  touchOrphanedDirectCollectionSend,
} from "@/services/payments/subscriptions/collection";
import type { Env } from "@/types/env";

const BATCH = RECURRING_PAYMENT_COLLECTION_CONFIG.batchSize;
/** A failed period is retried after this long, until the subscription pauses. */
const RETRY_AFTER_MS = RECURRING_PAYMENT_COLLECTION_CONFIG.retryAfterMinutes * 60 * 1000;

export type CollectDueDirectSubscriptionsResult = Record<
  DirectCollectionOutcome | "unresolved" | "errors",
  number
>;

/**
 * Collects the direct subscriptions due now (PRO-2493), for the open cluster scope's
 * environment. Recovery runs first: a subscription whose due period an attempt still holds (a run
 * that died mid-collection, or a confirmed pull whose due time never moved on) is left out of the
 * due list, so this pass resolves that attempt from the chain. Each runs as its own subscription mandate: money admission and the signing waist
 * admit it by the subscription's live row and its plan's collector wallet, never by whoever
 * created it, so revoking that key does not stop it. Canceling the subscription does.
 *
 * @param env - Runtime environment.
 * @param now - The tick time.
 * @returns Counts per outcome.
 */
export async function collectDueDirectSubscriptions(
  env: Env,
  now: Date
): Promise<CollectDueDirectSubscriptionsResult> {
  const result: CollectDueDirectSubscriptionsResult = {
    collected: 0,
    already_collected: 0,
    skipped: 0,
    ended: 0,
    failed: 0,
    unresolved: 0,
    errors: 0,
  };
  const { environment } = currentClusterScope();
  const repo = createPostgresPaymentSubscriptionsRepository(getDb(env));
  const staleBefore = new Date(
    now.getTime() - RECURRING_PAYMENT_COLLECTION_CONFIG.staleAfterMs
  ).toISOString();
  await settleOrphanedSends(repo, environment, staleBefore, result);
  const recoverable = await repo.listRecoverableDirectCollections({
    environment,
    staleBefore,
    limit: BATCH,
  });
  const due = await repo.listDueDirectSubscriptions({
    environment,
    dueBefore: now.toISOString(),
    retryBefore: new Date(now.getTime() - RETRY_AFTER_MS).toISOString(),
    limit: BATCH,
  });
  const targets = new CustodyRuntimeTargets(getDb(env), env);
  const recoverableIds = new Set(recoverable.map((row) => row.id));
  for (const row of [...recoverable, ...due]) {
    try {
      // Sequential on purpose: a bounded batch, each a guarded signing.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop -- bounded batch.
      const outcome = await collectRow(env, repo, targets, row);
      result[outcome] += 1;
    } catch (error) {
      result.errors += 1;
      logEvent("warn", {
        event: "sdp_api_direct_subscription_collection_failed",
        organization_id: row.organization_id,
        project_id: row.project_id,
        subscription_id: row.id,
        reason: error instanceof Error ? error.name : "unknown",
      });
      // A due row that failed before recording an attempt (an unreadable mint, say) waits out
      // the retry interval, so rows that keep failing never hold the front of every batch.
      if (!recoverableIds.has(row.id)) {
        await deferDueRow(repo, row, new Date(now.getTime() + RETRY_AFTER_MS));
      }
    }
  }
  return result;
}

async function deferDueRow(
  repo: ReturnType<typeof createPostgresPaymentSubscriptionsRepository>,
  row: PaymentSubscriptionRow,
  retryAt: Date
): Promise<void> {
  await repo
    .deferDirectCollection({
      subscriptionId: row.id,
      organizationId: row.organization_id,
      projectId: row.project_id,
      retryAt: retryAt.toISOString(),
    })
    .catch((deferError: unknown) => {
      logEvent("warn", {
        event: "sdp_api_direct_subscription_collection_defer_failed",
        subscription_id: row.id,
        reason: deferError instanceof Error ? deferError.name : "unknown",
      });
    });
}

/**
 * Resolves, from the chain, every saved collection send without starting a new one (PRO-2493):
 * the orphaned sends, and each attempt that still holds its subscription's due period. It signs
 * nothing, so it runs where collection is switched off too, and a pull that landed is recorded
 * even after the release channel stops offering the module.
 *
 * @param env - Runtime environment.
 * @param now - The tick time.
 * @returns Counts per outcome.
 */
export async function recoverDirectCollections(
  env: Env,
  now: Date
): Promise<CollectDueDirectSubscriptionsResult> {
  const result: CollectDueDirectSubscriptionsResult = {
    collected: 0,
    already_collected: 0,
    skipped: 0,
    ended: 0,
    failed: 0,
    unresolved: 0,
    errors: 0,
  };
  const { environment } = currentClusterScope();
  const repo = createPostgresPaymentSubscriptionsRepository(getDb(env));
  const staleBefore = new Date(
    now.getTime() - RECURRING_PAYMENT_COLLECTION_CONFIG.staleAfterMs
  ).toISOString();
  await settleOrphanedSends(repo, environment, staleBefore, result);
  const recoverable = await repo.listRecoverableDirectCollections({
    environment,
    staleBefore,
    limit: BATCH,
  });
  const rpc = createClusterRpc();
  for (const row of recoverable) {
    try {
      // react-doctor-disable-next-line react-doctor/async-await-in-loop -- bounded batch.
      const plan = await repo.getPlanById({
        planId: row.plan_id,
        organizationId: row.organization_id,
        projectId: row.project_id,
      });
      const recovered = plan
        ? await recoverHeldDirectCollection({
            repo,
            inTransaction: directCollectionTransaction(getDb(env)),
            rpc,
            subscription: row,
            plan,
            idempotencyKey: null,
          })
        : null;
      result[recovered?.outcome ?? "unresolved"] += 1;
    } catch (error) {
      result.errors += 1;
      logEvent("warn", {
        event: "sdp_api_direct_subscription_collection_recovery_failed",
        organization_id: row.organization_id,
        project_id: row.project_id,
        subscription_id: row.id,
        reason: error instanceof Error ? error.name : "unknown",
      });
    }
  }
  return result;
}

/**
 * Settles saved sends whose subscription ended or moved on while they were unresolved, so a pull
 * that landed is recorded even when no further collection is allowed. Only the attempts change.
 */
async function settleOrphanedSends(
  repo: ReturnType<typeof createPostgresPaymentSubscriptionsRepository>,
  environment: string,
  staleBefore: string,
  result: CollectDueDirectSubscriptionsResult
): Promise<void> {
  const orphaned = await repo.listOrphanedDirectCollectionSends({
    environment,
    staleBefore,
    limit: BATCH,
  });
  if (orphaned.length === 0) return;
  const rpc = createClusterRpc();
  for (const attempt of orphaned) {
    try {
      // react-doctor-disable-next-line react-doctor/async-await-in-loop -- bounded batch.
      await settleOrphanedDirectCollectionSend({ repo, rpc, attempt });
    } catch (error) {
      result.errors += 1;
      logEvent("warn", {
        event: "sdp_api_direct_subscription_orphaned_send_failed",
        organization_id: attempt.organization_id,
        project_id: attempt.project_id,
        subscription_id: attempt.subscription_id,
        attempt_id: attempt.id,
        reason: error instanceof Error ? error.name : "unknown",
      });
      // A failed read still takes its turn, so it never holds the queue's head.
      await touchOrphanedDirectCollectionSend(repo, attempt).catch((touchError: unknown) => {
        logEvent("warn", {
          event: "sdp_api_direct_subscription_orphaned_send_touch_failed",
          attempt_id: attempt.id,
          reason: touchError instanceof Error ? touchError.name : "unknown",
        });
      });
    }
  }
}

async function collectRow(
  env: Env,
  repo: ReturnType<typeof createPostgresPaymentSubscriptionsRepository>,
  targets: CustodyRuntimeTargets,
  row: PaymentSubscriptionRow
): Promise<DirectCollectionOutcome | "unresolved"> {
  const plan = await repo.getPlanById({
    planId: row.plan_id,
    organizationId: row.organization_id,
    projectId: row.project_id,
  });
  const pullerCustodyWalletId = plan?.puller_custody_wallet_id ?? null;
  const pullerWallet =
    plan && pullerCustodyWalletId
      ? await targets.findOperationalWalletById({
          organizationId: row.organization_id,
          projectId: row.project_id,
          custodyWalletId: pullerCustodyWalletId,
        })
      : null;
  // Activation requires a puller distinct from the owner, so only the puller address counts.
  const pullerAddress = plan?.puller_address ?? null;
  if (!plan || !pullerWallet || pullerWallet.publicKey !== pullerAddress) {
    // A pull sent before the collector became unusable is still resolved: that signs nothing.
    const recovered = plan
      ? await recoverHeldDirectCollection({
          repo,
          inTransaction: directCollectionTransaction(getDb(env)),
          rpc: createClusterRpc(),
          subscription: row,
          plan,
          idempotencyKey: null,
        })
      : null;
    if (recovered !== null) return recovered.outcome;
    logEvent("warn", {
      event: "sdp_api_direct_subscription_collector_unresolved",
      organization_id: row.organization_id,
      project_id: row.project_id,
      subscription_id: row.id,
    });
    return "unresolved";
  }
  const scope = { organizationId: row.organization_id, projectId: row.project_id };
  return runAsMoneyPrincipal({ kind: "subscription_mandate", subscriptionId: row.id }, async () => {
    const collected = await collectDirectSubscription({
      env,
      repo,
      inTransaction: directCollectionTransaction(getDb(env)),
      subscription: row,
      plan,
      pullerWallet,
      trigger: "automated",
      initiatedByKeyId: null,
      idempotencyKey: null,
      admitStart: () =>
        assertMoneyStartAdmitted(
          env,
          scope,
          { surface: "job", movement: "subscriptions.collect", subjectId: row.id },
          { custodyWalletId: pullerWallet.id }
        ),
    });
    return collected.outcome;
  });
}

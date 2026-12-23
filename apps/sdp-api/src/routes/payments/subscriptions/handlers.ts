import type { CounterpartyRow } from "@sdp/payments/counterparty";
import {
  isRecurringCollectionAttemptMetadata,
  type ListPaymentSubscriptionsResponse,
  type PaymentSubscription,
  type PaymentSubscriptionCollectionResponse,
  type PaymentSubscriptionPreparedTransaction,
  type PaymentSubscriptionPreparedTransactionResponse,
  type PaymentSubscriptionResponse,
} from "@sdp/types/payments";
import { normalizeNullableStoredTimestamp, normalizeStoredTimestamp } from "@sdp/types/timestamps";
import { z } from "zod";
import { getDb } from "@/db/client";
import type {
  PaymentSubscriptionCollectionAttemptRow,
  PaymentSubscriptionPlanRow,
  PaymentSubscriptionPreparedTransactionRow,
  PaymentSubscriptionRow,
} from "@/db/repositories/payment-subscriptions.repository";
import { getAuth, requireProjectId } from "@/lib/auth";
import { resolveCreatorUserId } from "@/lib/creator";
import {
  badRequest,
  badRequestParams,
  badRequestQuery,
  conflict,
  idempotencyKeyReused,
  internalError,
  notFound,
} from "@/lib/errors";
import { assertMoneyStartAdmitted } from "@/lib/money-admission";
import { created, success } from "@/lib/response";
import { getAuthorized } from "@/middleware/authorize";
import {
  getIdempotencyClaim,
  getIdempotencyRecordKey,
  markIdempotencyRecordMismatch,
} from "@/middleware/idempotency";
import type { MovementStepInput, RecordAnswer } from "@/middleware/movement-steps";
import type { ValidatedBodyContext } from "@/middleware/validate";
import { type AppContext, getPaymentSubscriptionsRepository } from "@/routes/payments/context";
import {
  mapCollectionAttemptRow,
  respondWithCollectionAttemptsPage,
} from "@/routes/payments/mappers";
import {
  isOrganizationCustodyWalletAddress,
  resolveScope,
  resolveWalletByCustodyWalletId,
} from "@/routes/payments/wallets";
import {
  buildSubscriptionAuthorization,
  type PreparedSubscriptionOperation,
  settleSubscriptionAuthorization,
  submitSubscriptionPreparedTransaction,
} from "@/services/payments/subscriptions/authorization";
import {
  collectDirectSubscription,
  type DirectCollectionOutcome,
  destinationUnavailable,
  directCollectionTransaction,
} from "@/services/payments/subscriptions/collection";
import {
  buildSubscriptionCancel,
  buildSubscriptionResume,
  cancelSubscriptionForMerchant,
  reconcileDirectSubscription,
} from "@/services/payments/subscriptions/lifecycle";
import {
  type buildSubscriptionTransactionSchema,
  type cancelSubscriptionSchema,
  type collectSubscriptionSchema,
  type createSubscriptionSchema,
  listSubscriptionsQuerySchema,
  type submitSubscriptionTransactionSchema,
  subscriptionIdParamsSchema,
  type unpauseSubscriptionSchema,
} from "./schemas";

function mapSubscription(row: PaymentSubscriptionRow): PaymentSubscription {
  return {
    id: row.id,
    organizationId: row.organization_id,
    projectId: row.project_id,
    planId: row.plan_id,
    counterpartyId: row.counterparty_id,
    subscriberAddress: row.subscriber_address,
    subscriberTokenAccount: row.subscriber_token_account,
    subscriptionPda: row.subscription_pda,
    subscriptionAuthorityAddress: row.subscription_authority_address,
    authorizationSignature: row.authorization_signature,
    status: row.status,
    currentPeriodStartAt: normalizeNullableStoredTimestamp(row.current_period_start_at),
    nextCollectionDueAt: normalizeNullableStoredTimestamp(row.next_collection_due_at),
    cancelAt: normalizeNullableStoredTimestamp(row.cancel_at),
    canceledAt: normalizeNullableStoredTimestamp(row.canceled_at),
    pausedReason: row.paused_reason,
    createdBy: row.created_by,
    createdAt: normalizeStoredTimestamp(row.created_at),
    updatedAt: normalizeStoredTimestamp(row.updated_at),
  };
}

async function getSubscriptionWithPlan(
  c: AppContext,
  subscriptionId: string
): Promise<{ plan: PaymentSubscriptionPlanRow; subscription: PaymentSubscriptionRow }> {
  const auth = getAuth(c);
  const projectId = requireProjectId(c);
  const repo = getPaymentSubscriptionsRepository(c);
  // A recurring payment's subscription is a 404 here, so no build ever serves one.
  const subscription = await getDirectSubscription(c, {
    subscriptionId,
    organizationId: auth.organizationId,
    projectId,
  });

  const plan = await repo.getPlanById({
    planId: subscription.plan_id,
    organizationId: auth.organizationId,
    projectId,
  });

  if (!plan) {
    throw notFound("Subscription plan");
  }

  return { plan, subscription };
}

/**
 * Refuses a subscription paid from one of the organization's SDP wallets (HOO-2339). Its payer's
 * authorization approves the program for u64::MAX, which for a custody wallet would leave SDP-held
 * funds unbounded and share the per-mint approval a recurring payment keeps at 0 between
 * collections. A custody wallet pays on a schedule through a recurring payment. One database read.
 *
 * @param c - The request.
 * @param subscriberAddress - The subscription's payer.
 * @throws AppError `CONFLICT` when the payer is one of the organization's SDP wallets.
 */
async function refuseCustodyWalletSubscriber(c: AppContext, subscriberAddress: string) {
  if (await isOrganizationCustodyWalletAddress(c, subscriberAddress)) {
    throw conflict(
      "The subscriber is one of this organization's SDP wallets. Use a recurring payment to pay from an SDP wallet."
    );
  }
}

export const createSubscription = async (
  c: ValidatedBodyContext<typeof createSubscriptionSchema>
) => {
  const auth = getAuth(c);
  const projectId = requireProjectId(c);
  const body = c.req.valid("json");

  const repo = getPaymentSubscriptionsRepository(c);
  // Both loaded in the project, whatever their status, by the route's authorize step.
  const { plan, counterparty } = getAuthorized<{
    plan: PaymentSubscriptionPlanRow;
    counterparty: CounterpartyRow;
  }>(c);
  if (plan.status === "archived") {
    throw badRequest("Cannot create a subscription for an archived plan");
  }
  // An inactive counterparty reads as missing, as the active-only lookup answered.
  if (counterparty.status !== "active") {
    throw notFound("Counterparty");
  }
  await refuseCustodyWalletSubscriber(c, body.subscriberAddress);

  const existing = await repo.listSubscriptions({
    organizationId: auth.organizationId,
    projectId,
    planId: body.planId,
    counterpartyId: body.counterpartyId,
    limit: 1,
    offset: 0,
  });
  if (existing.total > 0) {
    throw conflict("Counterparty already has a subscription for this plan");
  }

  const now = new Date().toISOString();
  const createdBy = await resolveCreatorUserId(c);

  const subscription = await repo.createSubscription({
    recurringOwned: false,
    id: `psub_${crypto.randomUUID()}`,
    organizationId: auth.organizationId,
    projectId,
    planId: body.planId,
    counterpartyId: body.counterpartyId,
    subscriberAddress: body.subscriberAddress,
    subscriberTokenAccount: null,
    subscriptionPda: null,
    subscriptionAuthorityAddress: null,
    authorizationSignature: null,
    status: "pending_authorization",
    currentPeriodStartAt: null,
    nextCollectionDueAt: null,
    createdBy,
    createdAt: now,
    updatedAt: now,
  });

  if (!subscription) {
    throw conflict("Counterparty already has a subscription for this plan");
  }

  const response: PaymentSubscriptionResponse = { subscription: mapSubscription(subscription) };
  return created(c, response);
};

function mapPreparedTransaction(
  row: PaymentSubscriptionPreparedTransactionRow
): PaymentSubscriptionPreparedTransaction {
  return {
    id: row.id,
    subscriptionId: row.subscription_id,
    operation: row.operation,
    status: row.status,
    transaction: row.unsigned_transaction,
    lastValidBlockHeight: row.last_valid_block_height,
    requiredSigners: [row.subscriber_address, row.fee_payer],
    signature: row.signature,
    error: row.error,
    submittedAt: row.submitted_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
  };
}

function preparedResponse(
  c: AppContext,
  result: PreparedSubscriptionOperation,
  status: 200 | 201 = 200
) {
  const response: PaymentSubscriptionPreparedTransactionResponse = {
    subscription: mapSubscription(result.subscription),
    preparedTransaction: mapPreparedTransaction(result.transaction),
  };
  return status === 201 ? created(c, response) : success(c, response);
}

/**
 * Builds the transaction the subscriber signs to authorize the subscription (PRO-2493). SDP
 * derives every account; the subscriber signs the returned bytes as they are and submits them.
 */
export const buildSubscriptionAuthorizationTransaction = async (
  c: ValidatedBodyContext<typeof buildSubscriptionTransactionSchema>
) => {
  const subscription = getAuthorized<PaymentSubscriptionRow>(c);
  await assertStandaloneSubscription(c, subscription);
  // One created before the create route refused it: refused here, before its authorization can
  // approve anything.
  await refuseCustodyWalletSubscriber(c, subscription.subscriber_address);
  const { plan } = await getSubscriptionWithPlan(c, subscription.id);
  const auth = getAuth(c);
  const result = await buildSubscriptionAuthorization({
    env: c.env,
    repo: getPaymentSubscriptionsRepository(c),
    subscription,
    plan,
    createdBy: await resolveCreatorUserId(c),
    initiatedByKeyId: auth.authType === "api_key" ? auth.id : null,
  });
  return preparedResponse(c, result, 201);
};

/**
 * Submits a build the subscriber signed. SDP checks the bytes, adds its fee-payer signature,
 * broadcasts, and activates the subscription once the delegation is on chain.
 */
export const submitSubscriptionTransaction = async (
  c: ValidatedBodyContext<typeof submitSubscriptionTransactionSchema>
) => {
  const { subscription, build } = getAuthorized<{
    subscription: PaymentSubscriptionRow;
    build: PaymentSubscriptionPreparedTransactionRow;
  }>(c);
  const repo = getPaymentSubscriptionsRepository(c);
  const { plan } = await getSubscriptionWithPlan(c, subscription.id);
  const result = await submitSubscriptionPreparedTransaction({
    c,
    env: c.env,
    repo,
    subscription,
    plan,
    build,
    signedTransaction: c.req.valid("json").signedTransaction,
    requestId: getIdempotencyClaim(c)?.key ?? null,
    // The confirmed transaction's effect, read back from chain.
    settle: (rpc, current, signature) =>
      build.operation === "authorize"
        ? settleSubscriptionAuthorization({
            repo,
            rpc,
            subscription: current,
            plan,
            authorizationSignature: signature,
          })
        : reconcileDirectSubscription({ repo, rpc, subscription: current, plan }),
  });
  return preparedResponse(c, result);
};

export const listSubscriptions = async (c: AppContext) => {
  const auth = getAuth(c);
  const projectId = requireProjectId(c);
  const parsed = listSubscriptionsQuerySchema.safeParse(c.req.query());

  if (!parsed.success) {
    throw badRequestQuery({ errors: z.treeifyError(parsed.error) });
  }

  const { page, pageSize, planId, counterpartyId, status, dueBefore } = parsed.data;
  const repo = getPaymentSubscriptionsRepository(c);
  const { rows, total } = await repo.listSubscriptions({
    organizationId: auth.organizationId,
    projectId,
    planId,
    counterpartyId,
    status,
    dueBefore,
    directOnly: true,
    limit: pageSize,
    offset: (page - 1) * pageSize,
  });

  const response: ListPaymentSubscriptionsResponse = {
    subscriptions: rows.map(mapSubscription),
    total,
    page,
    pageSize,
  };

  return success(c, response);
};

/**
 * A subscription the direct routes may read: one a recurring payment owns is a 404 here, as the
 * list leaves it out, so its record and history need `recurring.read`.
 */
async function getDirectSubscription(
  c: AppContext,
  key: { subscriptionId: string; organizationId: string; projectId: string }
): Promise<PaymentSubscriptionRow> {
  const repo = getPaymentSubscriptionsRepository(c);
  const [subscription, owned] = await Promise.all([
    repo.getSubscriptionById(key),
    repo.isRecurringPaymentSubscription(key),
  ]);
  if (!subscription || owned) {
    throw notFound("Subscription");
  }
  return subscription;
}

export const getSubscription = async (c: AppContext) => {
  const auth = getAuth(c);
  const projectId = requireProjectId(c);
  const params = subscriptionIdParamsSchema.safeParse(c.req.param());

  if (!params.success) {
    throw badRequestParams();
  }

  const subscription = await getDirectSubscription(c, {
    subscriptionId: params.data.subscriptionId,
    organizationId: auth.organizationId,
    projectId,
  });
  const response: PaymentSubscriptionResponse = { subscription: mapSubscription(subscription) };
  return success(c, response);
};

/**
 * Refuses a standalone-route transaction for a subscription a recurring payment owns: SDP signs
 * for those, and a cancel there is terminal (HOO-2339), so a prepared resume or collection would
 * bring back or charge a schedule SDP stopped.
 *
 * @param c - The request.
 * @param subscription - The subscription the route prepares a transaction for.
 * @throws AppError `CONFLICT` when a recurring payment owns it.
 */
async function assertStandaloneSubscription(
  c: AppContext,
  subscription: PaymentSubscriptionRow
): Promise<void> {
  const owned = await getPaymentSubscriptionsRepository(c).isRecurringPaymentSubscription({
    subscriptionId: subscription.id,
    organizationId: subscription.organization_id,
    projectId: subscription.project_id,
  });
  if (owned) {
    throw conflict(
      "This subscription belongs to a recurring payment. Manage it through /v1/payments/recurring-payments instead."
    );
  }
}

/** The two subscriber builds after authorization: the same shape, their own rules. */
async function buildSubscriberLifecycleTransaction(
  c: ValidatedBodyContext<typeof buildSubscriptionTransactionSchema>,
  build: typeof buildSubscriptionCancel
) {
  const subscription = getAuthorized<PaymentSubscriptionRow>(c);
  await assertStandaloneSubscription(c, subscription);
  const { plan } = await getSubscriptionWithPlan(c, subscription.id);
  const auth = getAuth(c);
  const result = await build({
    env: c.env,
    repo: getPaymentSubscriptionsRepository(c),
    subscription,
    plan,
    createdBy: await resolveCreatorUserId(c),
    initiatedByKeyId: auth.authType === "api_key" ? auth.id : null,
  });
  return preparedResponse(c, result, 201);
}

/** Builds the subscriber's cancel, which takes effect at the end of the current period. */
export const buildSubscriptionCancelTransaction = (
  c: ValidatedBodyContext<typeof buildSubscriptionTransactionSchema>
) => buildSubscriberLifecycleTransaction(c, buildSubscriptionCancel);

/** Builds the subscriber's resume of a cancel that has not taken effect yet. */
export const buildSubscriptionResumeTransaction = (
  c: ValidatedBodyContext<typeof buildSubscriptionTransactionSchema>
) => buildSubscriberLifecycleTransaction(c, buildSubscriptionResume);

/**
 * The merchant stops the subscription: SDP never collects from it again. The subscriber's
 * delegation stays on chain until they cancel it, but SDP is the plan's only puller.
 */
export const cancelSubscriptionRoute = async (
  c: ValidatedBodyContext<typeof cancelSubscriptionSchema>
) => {
  const subscription = getAuthorized<PaymentSubscriptionRow>(c);
  await assertStandaloneSubscription(c, subscription);
  const canceled = await cancelSubscriptionForMerchant({
    repo: getPaymentSubscriptionsRepository(c),
    subscription,
  });
  const response: PaymentSubscriptionResponse = { subscription: mapSubscription(canceled) };
  return success(c, response);
};

function collectionResponse(
  subscription: PaymentSubscriptionRow,
  attempt: PaymentSubscriptionCollectionAttemptRow | null,
  outcome: DirectCollectionOutcome
): PaymentSubscriptionCollectionResponse {
  return {
    subscription: mapSubscription(subscription),
    collectionAttempt: attempt === null ? null : mapCollectionAttemptRow(attempt),
    outcome,
  };
}

/**
 * Collects the subscription's due period now (PRO-2493): the same pull the collection job makes,
 * signed by the plan's collector wallet, admitted as the caller.
 */
export const collectSubscriptionRoute = async (
  c: ValidatedBodyContext<typeof collectSubscriptionSchema>
) => {
  const subscription = getAuthorized<PaymentSubscriptionRow>(c);
  await assertStandaloneSubscription(c, subscription);
  // An SDP wallet pays on a schedule only through a recurring payment.
  await refuseCustodyWalletSubscriber(c, subscription.subscriber_address);
  if (
    subscription.next_collection_due_at === null ||
    Date.parse(subscription.next_collection_due_at) > Date.now()
  ) {
    throw conflict("The subscription has no collection due yet");
  }
  const { plan } = await getSubscriptionWithPlan(c, subscription.id);
  if (plan.puller_custody_wallet_id === null) {
    throw conflict("The subscription's plan has no collector wallet");
  }
  const pullerWallet = resolveWalletByCustodyWalletId(
    (await resolveScope(c)).wallets,
    plan.puller_custody_wallet_id
  );
  const auth = getAuth(c);
  const result = await collectDirectSubscription({
    env: c.env,
    repo: getPaymentSubscriptionsRepository(c),
    inTransaction: directCollectionTransaction(getDb(c.env)),
    subscription,
    plan,
    pullerWallet,
    trigger: "manual",
    initiatedByKeyId: auth.authType === "api_key" ? auth.id : null,
    idempotencyKey: getIdempotencyRecordKey(c) ?? null,
    admitStart: () =>
      assertMoneyStartAdmitted(
        c.env,
        { organizationId: subscription.organization_id, projectId: subscription.project_id },
        { surface: "http", movement: "subscriptions.collect", subjectId: subscription.id },
        { custodyWalletId: pullerWallet.id }
      ),
  });
  return success(c, collectionResponse(result.subscription, result.attempt, result.outcome));
};

/**
 * Collect, answered from the attempt its key claimed: a retry returns the period it collected
 * and never pulls a second one.
 */
export async function findSubscriptionCollectReplay(
  c: AppContext,
  _input: MovementStepInput<PaymentSubscriptionRow>,
  idempotencyKey: string
): Promise<RecordAnswer | null> {
  const subscription = getAuthorized<PaymentSubscriptionRow>(c);
  const repo = getPaymentSubscriptionsRepository(c);
  const [direct, other] = await Promise.all([
    repo.findDirectCollectionAttemptByIdempotencyKey({
      organizationId: subscription.organization_id,
      projectId: subscription.project_id,
      idempotencyKey,
    }),
    repo.findCollectionAttemptByIdempotencyKey({
      organizationId: subscription.organization_id,
      projectId: subscription.project_id,
      idempotencyKey,
    }),
  ]);
  const attempt = direct ?? other;
  if (attempt === null) return null;
  if (
    isRecurringCollectionAttemptMetadata(attempt.metadata) ||
    attempt.subscription_id !== subscription.id
  ) {
    markIdempotencyRecordMismatch(c);
    throw idempotencyKeyReused();
  }
  const outcome =
    attempt.status === "skipped" && attempt.metadata.alreadyCollected === true
      ? "already_collected"
      : replayedCollectionOutcome(attempt.status);
  if (outcome === null) return null;
  return {
    fingerprint: null,
    respond: () => success(c, collectionResponse(subscription, attempt, outcome)),
  };
}

/**
 * What a keyed collect's attempt answers, or null while it is unsettled: the request runs again
 * and resolves that attempt from the chain, or refuses while it is in flight.
 */
function replayedCollectionOutcome(
  status: PaymentSubscriptionCollectionAttemptRow["status"]
): DirectCollectionOutcome | null {
  switch (status) {
    case "confirmed":
      return "collected";
    case "skipped":
      return "skipped";
    case "failed":
      return "failed";
    case "pending":
    case "processing":
    case "sent":
      return null;
    default: {
      const exhaustive: never = status;
      throw internalError(`Unknown collection attempt status: ${exhaustive}`);
    }
  }
}

/**
 * Resumes collections on a subscription SDP paused after failed collections: the next period's
 * collection is due at once. A subscription the subscriber canceled is not this route's.
 */
export const unpauseSubscriptionRoute = async (
  c: ValidatedBodyContext<typeof unpauseSubscriptionSchema>
) => {
  const subscription = getAuthorized<PaymentSubscriptionRow>(c);
  await assertStandaloneSubscription(c, subscription);
  // Running already answers as it is: a retry of an unpause that landed finds it `active`, or
  // `canceling` when the subscriber's cancel was pending.
  if (subscription.status === "active" || subscription.status === "canceling") {
    return success(c, { subscription: mapSubscription(subscription) });
  }
  if (subscription.status !== "paused") {
    throw conflict("Only a paused subscription can be unpaused");
  }
  const repo = getPaymentSubscriptionsRepository(c);
  const plan = await repo.getPlanById({
    planId: subscription.plan_id,
    organizationId: subscription.organization_id,
    projectId: subscription.project_id,
  });
  if (plan?.status !== "active") {
    throw conflict("The subscription's plan must be active");
  }
  // A subscription paused for its destination stays paused until the plan pays somewhere live.
  const destinationLive = await repo.isDirectPlanDestinationLive({
    planId: subscription.plan_id,
    organizationId: subscription.organization_id,
    projectId: subscription.project_id,
  });
  if (!destinationLive) throw destinationUnavailable();
  const now = new Date().toISOString();
  const unpaused = await repo.updateSubscription({
    subscriptionId: subscription.id,
    organizationId: subscription.organization_id,
    projectId: subscription.project_id,
    // A cancel the subscriber made while it was paused still ends it at the period's end.
    status: subscription.cancel_at === null ? "active" : "canceling",
    pausedReason: null,
    failedCollectionAttempts: 0,
    nextCollectionDueAt: now,
    expectedStatus: "paused",
    updatedAt: now,
  });
  if (!unpaused) throw conflict("Subscription changed concurrently");
  const response: PaymentSubscriptionResponse = { subscription: mapSubscription(unpaused) };
  return success(c, response);
};

export const listSubscriptionCollectionAttempts = async (c: AppContext) => {
  const auth = getAuth(c);
  const projectId = requireProjectId(c);
  const params = subscriptionIdParamsSchema.safeParse(c.req.param());

  if (!params.success) {
    throw badRequestParams();
  }

  return respondWithCollectionAttemptsPage(c, async (page) => {
    const repo = getPaymentSubscriptionsRepository(c);
    await getDirectSubscription(c, {
      subscriptionId: params.data.subscriptionId,
      organizationId: auth.organizationId,
      projectId,
    });
    return repo.listCollectionAttempts({
      organizationId: auth.organizationId,
      projectId,
      subscriptionId: params.data.subscriptionId,
      ...page,
    });
  });
};

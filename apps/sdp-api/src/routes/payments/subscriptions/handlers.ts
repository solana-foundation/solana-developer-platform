import type { CounterpartyRow } from "@sdp/payments/counterparty";
import { createClusterRpc } from "@sdp/rpc/factory";
import { assertValidAddress } from "@sdp/solana/address";
import type {
  ListPaymentSubscriptionsResponse,
  PaymentSubscription,
  PaymentSubscriptionPreparedTransaction,
  PaymentSubscriptionPreparedTransactionResponse,
  PaymentSubscriptionResponse,
  PreparePaymentSubscriptionCollectionResponse,
  PreparePaymentSubscriptionLifecycleResponse,
} from "@sdp/types/payments";
import { type Address, createNoopSigner } from "@solana/kit";
import {
  fetchMaybeSubscriptionDelegation,
  findSubscriptionDelegationPda,
  getCancelSubscriptionOverlayInstructionAsync,
  getResumeSubscriptionOverlayInstructionAsync,
  getTransferSubscriptionOverlayInstructionAsync,
} from "@solana/subscriptions";
import { z } from "zod";
import type {
  PaymentSubscriptionPlanRow,
  PaymentSubscriptionPreparedTransactionRow,
  PaymentSubscriptionRow,
} from "@/db/repositories/payment-subscriptions.repository";
import { getAuth, requireProjectId } from "@/lib/auth";
import { resolveCreatorUserId } from "@/lib/creator";
import { badRequest, badRequestParams, badRequestQuery, conflict, notFound } from "@/lib/errors";
import { created, success } from "@/lib/response";
import { getAuthorized } from "@/middleware/authorize";
import { getIdempotencyClaim } from "@/middleware/idempotency";
import type { ValidatedBodyContext } from "@/middleware/validate";
import { type AppContext, getPaymentSubscriptionsRepository } from "@/routes/payments/context";
import { respondWithCollectionAttemptsPage } from "@/routes/payments/mappers";
import {
  isOrganizationCustodyWalletAddress,
  resolveScope,
  resolveWallet,
} from "@/routes/payments/wallets";
import {
  assertSubscriptionTokenMint,
  buildPreparedSubscriptionTransaction,
  derivePlanAddresses,
  resolvePlanRuntime,
} from "@/services/payments/recurring-payments/shared";
import {
  buildSubscriptionAuthorization,
  type PreparedSubscriptionOperation,
  settleSubscriptionAuthorization,
  submitSubscriptionPreparedTransaction,
} from "@/services/payments/subscriptions/authorization";
import {
  resolveRequestSponsorshipScope,
  resolveSponsoredFeePayer,
} from "@/services/sponsorship.service";
import {
  type buildSubscriptionTransactionSchema,
  type createSubscriptionSchema,
  listSubscriptionsQuerySchema,
  preparedTransactionParamsSchema,
  type prepareSubscriptionCollectionSchema,
  type prepareSubscriptionLifecycleSchema,
  type submitSubscriptionTransactionSchema,
  subscriptionIdParamsSchema,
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
    currentPeriodStartAt: row.current_period_start_at,
    nextCollectionDueAt: row.next_collection_due_at,
    cancelAt: row.cancel_at,
    canceledAt: row.canceled_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function getExpectedSubscriptionExpiresAtTs(subscriptionPda: Address): Promise<bigint> {
  const onChainSubscription = await fetchMaybeSubscriptionDelegation(
    createClusterRpc(),
    subscriptionPda,
    { commitment: "confirmed" }
  );
  if (!onChainSubscription.exists) {
    throw conflict("Subscription was not found on-chain");
  }
  return onChainSubscription.data.expiresAtTs;
}

async function getSubscriptionWithPlan(
  c: AppContext,
  subscriptionId: string
): Promise<{ plan: PaymentSubscriptionPlanRow; subscription: PaymentSubscriptionRow }> {
  const auth = getAuth(c);
  const projectId = requireProjectId(c);
  const repo = getPaymentSubscriptionsRepository(c);
  const subscription = await repo.getSubscriptionById({
    subscriptionId,
    organizationId: auth.organizationId,
    projectId,
  });

  if (!subscription) {
    throw notFound("Subscription");
  }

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
  const subscription = getAuthorized<PaymentSubscriptionRow>(c);
  const params = preparedTransactionParamsSchema.parse(c.req.param());
  const repo = getPaymentSubscriptionsRepository(c);
  const build = await repo.getPreparedTransactionById({
    id: params.transactionId,
    organizationId: subscription.organization_id,
    projectId: subscription.project_id,
    subscriptionId: subscription.id,
  });
  if (!build) throw notFound("Prepared transaction");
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
    settle: (rpc, current) =>
      settleSubscriptionAuthorization({
        repo,
        rpc,
        subscription: current,
        plan,
        authorizationSignature: null,
      }),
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

export const getSubscription = async (c: AppContext) => {
  const auth = getAuth(c);
  const projectId = requireProjectId(c);
  const params = subscriptionIdParamsSchema.safeParse(c.req.param());

  if (!params.success) {
    throw badRequestParams();
  }

  const repo = getPaymentSubscriptionsRepository(c);
  const subscription = await repo.getSubscriptionById({
    subscriptionId: params.data.subscriptionId,
    organizationId: auth.organizationId,
    projectId,
  });

  if (!subscription) {
    throw notFound("Subscription");
  }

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

async function prepareSubscriptionLifecycle(
  c: ValidatedBodyContext<typeof prepareSubscriptionLifecycleSchema>,
  operation: "cancel" | "resume"
): Promise<Response> {
  const params = subscriptionIdParamsSchema.safeParse(c.req.param());

  if (!params.success) {
    throw badRequestParams();
  }

  const { plan, subscription } = await getSubscriptionWithPlan(c, params.data.subscriptionId);
  if (operation === "resume") {
    await assertStandaloneSubscription(c, subscription);
  }
  const { planPda } = await derivePlanAddresses(plan);
  const subscriber = assertValidAddress(subscription.subscriber_address, "subscriberAddress");
  const [derivedSubscriptionPda] = await findSubscriptionDelegationPda({ planPda, subscriber });
  const subscriptionPda = subscription.subscription_pda
    ? assertValidAddress(subscription.subscription_pda, "subscriptionPda")
    : derivedSubscriptionPda;
  const tokenMint = assertSubscriptionTokenMint(plan.token);
  const subscriberSigner = createNoopSigner(subscriber);
  const instruction =
    operation === "cancel"
      ? await getCancelSubscriptionOverlayInstructionAsync({
          planPda,
          subscriber: subscriberSigner,
          subscriptionPda,
        })
      : await getResumeSubscriptionOverlayInstructionAsync({
          expectedExpiresAtTs: await getExpectedSubscriptionExpiresAtTs(subscriptionPda),
          planPda,
          subscriber: subscriberSigner,
          subscriptionPda,
          tokenMint,
        });
  const preparedTransaction = await buildPreparedSubscriptionTransaction(
    await resolveSponsoredFeePayer(c.env, resolveRequestSponsorshipScope(c)),
    [instruction],
    [subscriber]
  );
  const response: PreparePaymentSubscriptionLifecycleResponse = {
    subscription: mapSubscription(subscription),
    preparedTransaction,
  };

  return success(c, response);
}

export const prepareCancelSubscription = async (
  c: ValidatedBodyContext<typeof prepareSubscriptionLifecycleSchema>
) => prepareSubscriptionLifecycle(c, "cancel");

export const prepareResumeSubscription = async (
  c: ValidatedBodyContext<typeof prepareSubscriptionLifecycleSchema>
) => prepareSubscriptionLifecycle(c, "resume");

export const prepareSubscriptionCollection = async (
  c: ValidatedBodyContext<typeof prepareSubscriptionCollectionSchema>
) => {
  const params = subscriptionIdParamsSchema.safeParse(c.req.param());

  if (!params.success) {
    throw badRequestParams();
  }

  const body = c.req.valid("json");

  const { plan, subscription } = await getSubscriptionWithPlan(c, params.data.subscriptionId);
  await assertStandaloneSubscription(c, subscription);
  // One authorized before the create-time refusal: a recurring collect from the same wallet now
  // resets the shared allowance to zero, so its pull would fail on chain.
  await refuseCustodyWalletSubscriber(c, subscription.subscriber_address);
  if (subscription.status !== "active") {
    throw badRequest("Subscription must be active before collection");
  }
  if (plan.status !== "active") {
    throw badRequest("Subscription plan must be active before collection");
  }

  const scope = await resolveScope(c);
  const callerWallet = resolveWallet(scope.wallets, plan.puller_wallet_id ?? plan.owner_wallet_id);

  const { amountBaseUnits, mint, tokenProgram } = await resolvePlanRuntime(plan);
  const { planPda } = await derivePlanAddresses(plan);
  const subscriber = assertValidAddress(subscription.subscriber_address, "subscriberAddress");
  const [derivedSubscriptionPda] = await findSubscriptionDelegationPda({ planPda, subscriber });
  const subscriptionPda = subscription.subscription_pda
    ? assertValidAddress(subscription.subscription_pda, "subscriptionPda")
    : derivedSubscriptionPda;
  const receiverAta = assertValidAddress(body.receiverTokenAccount, "receiverTokenAccount");
  const caller = assertValidAddress(callerWallet.publicKey, "caller");
  const instruction = await getTransferSubscriptionOverlayInstructionAsync({
    amount: amountBaseUnits,
    caller: createNoopSigner(caller),
    delegator: subscriber,
    planPda,
    receiverAta,
    subscriptionPda,
    tokenMint: mint,
    tokenProgram,
  });
  const preparedTransaction = await buildPreparedSubscriptionTransaction(
    await resolveSponsoredFeePayer(c.env, resolveRequestSponsorshipScope(c)),
    [instruction],
    [caller]
  );
  const response: PreparePaymentSubscriptionCollectionResponse = {
    subscription: mapSubscription(subscription),
    preparedTransaction,
  };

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
    const subscription = await repo.getSubscriptionById({
      subscriptionId: params.data.subscriptionId,
      organizationId: auth.organizationId,
      projectId,
    });
    if (!subscription) {
      throw notFound("Subscription");
    }
    return repo.listCollectionAttempts({
      organizationId: auth.organizationId,
      projectId,
      subscriptionId: params.data.subscriptionId,
      ...page,
    });
  });
};

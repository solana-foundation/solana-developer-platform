import type { CounterpartyRow } from "@sdp/payments/counterparty";
import { createClusterRpc } from "@sdp/rpc/factory";
import { assertValidAddress } from "@sdp/solana/address";
import type {
  ListPaymentSubscriptionsResponse,
  PaymentSubscription,
  PaymentSubscriptionResponse,
  PreparePaymentSubscriptionAuthorizationResponse,
  PreparePaymentSubscriptionCollectionResponse,
  PreparePaymentSubscriptionLifecycleResponse,
} from "@sdp/types/payments";
import { normalizeNullableStoredTimestamp, normalizeStoredTimestamp } from "@sdp/types/timestamps";
import { type Address, createNoopSigner } from "@solana/kit";
import {
  fetchMaybeSubscriptionDelegation,
  findSubscriptionAuthorityPda,
  findSubscriptionDelegationPda,
  getCancelSubscriptionOverlayInstructionAsync,
  getInitSubscriptionAuthorityOverlayInstructionAsync,
  getResumeSubscriptionOverlayInstructionAsync,
  getSubscribeOverlayInstructionAsync,
  getTransferSubscriptionOverlayInstructionAsync,
} from "@solana/subscriptions";
import { z } from "zod";
import type {
  PaymentSubscriptionPlanRow,
  PaymentSubscriptionRow,
} from "@/db/repositories/payment-subscriptions.repository";
import { getAuth, requireProjectId } from "@/lib/auth";
import { resolveCreatorUserId } from "@/lib/creator";
import { badRequest, badRequestParams, badRequestQuery, conflict, notFound } from "@/lib/errors";
import { created, success } from "@/lib/response";
import { getAuthorized } from "@/middleware/authorize";
import type { ValidatedBodyContext } from "@/middleware/validate";
import { type AppContext, getPaymentSubscriptionsRepository } from "@/routes/payments/context";
import { respondWithCollectionAttemptsPage } from "@/routes/payments/mappers";
import {
  isOrganizationCustodyWalletAddress,
  resolveScope,
  resolveWallet,
} from "@/routes/payments/wallets";
import { parseI64String, parseU64String } from "@/services/payment-operation.service";
import {
  assertSubscriptionTokenMint,
  buildPreparedSubscriptionTransaction,
  derivePlanAddresses,
  resolvePlanRuntime,
} from "@/services/payments/recurring-payments/shared";
import {
  resolveRequestSponsorshipScope,
  resolveSponsoredFeePayer,
} from "@/services/sponsorship.service";
import {
  type createSubscriptionSchema,
  listSubscriptionsQuerySchema,
  type prepareSubscriptionAuthorizationSchema,
  type prepareSubscriptionCollectionSchema,
  type prepareSubscriptionLifecycleSchema,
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
    currentPeriodStartAt: normalizeNullableStoredTimestamp(row.current_period_start_at),
    nextCollectionDueAt: normalizeNullableStoredTimestamp(row.next_collection_due_at),
    cancelAt: normalizeNullableStoredTimestamp(row.cancel_at),
    canceledAt: normalizeNullableStoredTimestamp(row.canceled_at),
    createdBy: row.created_by,
    createdAt: normalizeStoredTimestamp(row.created_at),
    updatedAt: normalizeStoredTimestamp(row.updated_at),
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

async function persistSubscriptionAuthorizationAddresses(
  c: AppContext,
  subscription: PaymentSubscriptionRow,
  input: {
    subscriberTokenAccount: Address;
    subscriptionPda: Address;
    subscriptionAuthorityAddress: Address;
  }
): Promise<PaymentSubscriptionRow> {
  if (
    subscription.subscriber_token_account === input.subscriberTokenAccount &&
    subscription.subscription_pda === input.subscriptionPda &&
    subscription.subscription_authority_address === input.subscriptionAuthorityAddress
  ) {
    return subscription;
  }

  const updated = await getPaymentSubscriptionsRepository(c).updateSubscription({
    subscriptionId: subscription.id,
    organizationId: subscription.organization_id,
    projectId: subscription.project_id,
    subscriberTokenAccount: input.subscriberTokenAccount,
    subscriptionPda: input.subscriptionPda,
    subscriptionAuthorityAddress: input.subscriptionAuthorityAddress,
    expectedStatus: "pending_authorization",
    updatedAt: new Date().toISOString(),
  });

  if (!updated) {
    throw conflict("Subscription authorization state changed while preparing authorization");
  }

  return updated;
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

export const prepareSubscriptionAuthorization = async (
  c: ValidatedBodyContext<typeof prepareSubscriptionAuthorizationSchema>
) => {
  const params = subscriptionIdParamsSchema.safeParse(c.req.param());

  if (!params.success) {
    throw badRequestParams();
  }

  const body = c.req.valid("json");

  const { plan, subscription } = await getSubscriptionWithPlan(c, params.data.subscriptionId);
  // One created before the create route refused it: refused here, before its authorization can
  // approve anything.
  await refuseCustodyWalletSubscriber(c, subscription.subscriber_address);
  if (plan.status !== "active") {
    throw badRequest("Subscription plan must be active before authorization");
  }
  if (subscription.status !== "pending_authorization") {
    throw badRequest("Subscription authorization can only be prepared while pending authorization");
  }

  const { owner, planId, planPda } = await derivePlanAddresses(plan);
  const subscriber = assertValidAddress(subscription.subscriber_address, "subscriberAddress");
  const subscriberTokenAccount = assertValidAddress(
    body.subscriberTokenAccount,
    "subscriberTokenAccount"
  );
  const { amountBaseUnits, mint, tokenProgram } = await resolvePlanRuntime(plan);
  const expectedCreatedAt = parseU64String(body.expectedPlanCreatedAt, "expectedPlanCreatedAt");
  const expectedSubscriptionAuthorityInitId = parseI64String(
    body.expectedSubscriptionAuthorityInitId,
    // biome-ignore lint/security/noSecrets: Field name used for validation errors, not a secret.
    "expectedSubscriptionAuthorityInitId"
  );
  const [subscriptionAuthorityAddress] = await findSubscriptionAuthorityPda({
    tokenMint: mint,
    user: subscriber,
  });
  const [subscriptionPda] = await findSubscriptionDelegationPda({ planPda, subscriber });
  const feePayer = await resolveSponsoredFeePayer(c.env, resolveRequestSponsorshipScope(c));
  const payer = createNoopSigner(feePayer);
  const subscriberSigner = createNoopSigner(subscriber);
  const initAuthorityInstruction = await getInitSubscriptionAuthorityOverlayInstructionAsync({
    owner: subscriberSigner,
    payer,
    tokenMint: mint,
    tokenProgram,
    userAta: subscriberTokenAccount,
  });
  const subscribeInstruction = await getSubscribeOverlayInstructionAsync({
    expectedAmount: amountBaseUnits,
    expectedCreatedAt,
    expectedPeriodHours: BigInt(plan.period_hours),
    expectedSubscriptionAuthorityInitId,
    merchant: owner,
    payer,
    planId,
    subscriber: subscriberSigner,
    tokenMint: mint,
  });
  const updatedSubscription = await persistSubscriptionAuthorizationAddresses(c, subscription, {
    subscriberTokenAccount,
    subscriptionAuthorityAddress,
    subscriptionPda,
  });
  const preparedTransaction = await buildPreparedSubscriptionTransaction(
    feePayer,
    [initAuthorityInstruction, subscribeInstruction],
    [subscriber]
  );
  const response: PreparePaymentSubscriptionAuthorizationResponse = {
    subscription: mapSubscription(updatedSubscription),
    subscriptionAuthorityAddress,
    subscriptionPda,
    preparedTransaction,
  };

  return success(c, response);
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

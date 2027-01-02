import type { PaymentRequestRow } from "@/db/repositories/payment-requests.repository";
import type {
  PaymentSubscriptionPlanRow,
  PaymentSubscriptionPreparedTransactionRow,
  PaymentSubscriptionRow,
} from "@/db/repositories/payment-subscriptions.repository";
import { createPaymentRequestsRepository } from "@/db/repositories/repository-factory";
import { getAuth, requireProjectId } from "@/lib/auth";
import { notFound, walletNotFound } from "@/lib/errors";
import { assertCallerWalletInScope } from "@/lib/money-admission";
import { getRequestTenantScope } from "@/lib/tenant-scope";
import type { AuthorizeInput } from "@/middleware/authorize";
import { paymentRequestParamsSchema } from "@/routes/payments/payment-requests/schemas";
import type { SubscriptionPlanDestinationInput } from "@/routes/payments/subscription-plans/schemas";
import {
  type AppContext,
  getCounterpartiesRepository,
  getCounterpartyAccountsRepository,
  getPaymentSubscriptionsRepository,
} from "./context";
import { findRetainedPaymentWalletByWalletId } from "./wallets";

/**
 * Access checks for the payment routes that name wallets, plans and
 * counterparties (HOO-1918, ADR 0009). Each loads what the request names in the
 * caller's project, whatever its status. Project-scoped: whether a key may
 * sign with a wallet is the custody signer's decision (HOO-2099). State (an
 * archived plan, an inactive wallet) stays in the handler.
 */

function body<T>(input: AuthorizeInput): T {
  // SAFETY: each check is mounted after validateBody with the route's schema.
  return input.body as T;
}

function planIdParam(input: AuthorizeInput): string {
  // SAFETY: mounted after validateParams(subscriptionPlanIdParamsSchema).
  return (input.params as { planId: string }).planId;
}

/** Payment-request create: the receiving wallet, in the caller's project. */
export async function authorizePaymentRequest(c: AppContext, input: AuthorizeInput) {
  const { walletId } = body<{ walletId: string }>(input);
  if (!(await findRetainedPaymentWalletByWalletId(c, walletId))) {
    throw walletNotFound();
  }
}

/**
 * A write to an existing payment request (cancel): the request, in the caller's project,
 * whatever its status. Whether it can still be canceled is the handler's.
 *
 * @param c - The request context.
 * @param input - The validated request; its params name the payment request.
 * @returns The payment request as read.
 * @throws AppError `NOT_FOUND` when the request is not in the caller's project.
 */
export async function authorizeExistingPaymentRequest(
  c: AppContext,
  input: AuthorizeInput
): Promise<PaymentRequestRow> {
  const { paymentRequestId } = paymentRequestParamsSchema.parse(input.params);
  const row = await createPaymentRequestsRepository(
    c.env,
    getRequestTenantScope(c)
  ).getPaymentRequestById({
    requestId: paymentRequestId,
    organizationId: getAuth(c).organizationId,
    projectId: requireProjectId(c),
  });
  if (!row) throw notFound("Payment request");
  return row;
}

/**
 * The owner wallet, any puller wallet, and the destination the body names (a wallet, or a
 * counterparty and its account), each in the caller's project whatever its status, so a foreign
 * one is a 404 before the key. Whether it is active is the handler's.
 */
async function authorizePlanWallets(
  c: AppContext,
  ownerWalletId: string,
  pullerWalletId: string | null | undefined,
  destination?: SubscriptionPlanDestinationInput | null
): Promise<void> {
  const walletIds = [ownerWalletId];
  if (typeof pullerWalletId === "string") walletIds.push(pullerWalletId);
  if (destination?.type === "wallet") walletIds.push(destination.walletId);
  const [wallets] = await Promise.all([
    Promise.all(walletIds.map((walletId) => findRetainedPaymentWalletByWalletId(c, walletId))),
    destination?.type === "counterparty_account"
      ? authorizeCounterpartyAccount(c, destination)
      : Promise.resolve(),
  ]);
  if (wallets.some((wallet) => wallet === null)) {
    throw walletNotFound();
  }
}

/** A counterparty and its account, in the caller's project, whatever their status. */
async function authorizeCounterpartyAccount(
  c: AppContext,
  destination: { counterpartyId: string; counterpartyAccountId: string }
): Promise<void> {
  const tenant = { organizationId: getAuth(c).organizationId, projectId: requireProjectId(c) };
  const [counterparty, account] = await Promise.all([
    getCounterpartiesRepository(c).getCounterpartyById({
      counterpartyId: destination.counterpartyId,
      ...tenant,
    }),
    getCounterpartyAccountsRepository(c).getCounterpartyAccountById({
      counterpartyAccountId: destination.counterpartyAccountId,
      counterpartyId: destination.counterpartyId,
      ...tenant,
    }),
  ]);
  if (!counterparty) throw notFound("Counterparty");
  if (!account) throw notFound("Counterparty account");
}

/** Plan create: the owner wallet, any puller wallet and the destination the body names. */
export async function authorizeSubscriptionPlanCreate(c: AppContext, input: AuthorizeInput) {
  const { ownerWalletId, pullerWalletId, destination } = body<{
    ownerWalletId: string;
    pullerWalletId?: string;
    destination?: SubscriptionPlanDestinationInput;
  }>(input);
  await authorizePlanWallets(c, ownerWalletId, pullerWalletId, destination);
}

/**
 * A plan the direct-subscription routes may touch, or null: one a recurring payment uses is the
 * recurring payment's, so these routes neither show it nor change it (an archive would stop the
 * recurring payment's collections).
 */
export async function getDirectPlanById(
  c: AppContext,
  key: { planId: string; organizationId: string; projectId: string }
): Promise<PaymentSubscriptionPlanRow | null> {
  const repo = getPaymentSubscriptionsRepository(c);
  const [plan, owned] = await Promise.all([
    repo.getPlanById(key),
    repo.isRecurringPaymentPlan(key),
  ]);
  return plan && !owned ? plan : null;
}

/** Plan update: the plan in the caller's project, its owner wallet, and any new puller wallet. */
export async function authorizeSubscriptionPlanUpdate(c: AppContext, input: AuthorizeInput) {
  const plan = await getDirectPlanById(c, {
    planId: planIdParam(input),
    organizationId: getAuth(c).organizationId,
    projectId: requireProjectId(c),
  });
  if (!plan) {
    throw notFound("Subscription plan");
  }
  const { pullerWalletId, destination } = body<{
    pullerWalletId?: string | null;
    destination?: SubscriptionPlanDestinationInput | null;
  }>(input);
  await authorizePlanWallets(c, plan.owner_wallet_id, pullerWalletId, destination);
  return plan;
}

/**
 * Plan activation: the plan in the caller's project, its owner wallet, which signs now, and its
 * collector, which the collect job signs with later under each subscription's mandate. Both must
 * be in the caller's wallet scope, refused before the Idempotency-Key is claimed.
 */
export async function authorizeSubscriptionPlanActivate(c: AppContext, input: AuthorizeInput) {
  const auth = getAuth(c);
  const plan = await getDirectPlanById(c, {
    planId: planIdParam(input),
    organizationId: auth.organizationId,
    projectId: requireProjectId(c),
  });
  if (!plan) {
    throw notFound("Subscription plan");
  }
  const walletIds = [plan.owner_wallet_id];
  if (plan.puller_wallet_id !== null) walletIds.push(plan.puller_wallet_id);
  const wallets = await Promise.all(
    walletIds.map((walletId) => findRetainedPaymentWalletByWalletId(c, walletId))
  );
  for (const wallet of wallets) {
    if (wallet === null) throw walletNotFound();
    assertCallerWalletInScope(auth, wallet.id);
  }
  return plan;
}

/** A write to an existing subscription: the subscription, in the caller's project. */
export async function authorizeExistingSubscription(c: AppContext, input: AuthorizeInput) {
  // SAFETY: mounted after validateParams with a schema that has `subscriptionId`.
  const { subscriptionId } = input.params as { subscriptionId: string };
  const key = {
    subscriptionId,
    organizationId: getAuth(c).organizationId,
    projectId: requireProjectId(c),
  };
  const repo = getPaymentSubscriptionsRepository(c);
  const [subscription, owned] = await Promise.all([
    repo.getSubscriptionById(key),
    repo.isRecurringPaymentSubscription(key),
  ]);
  // A recurring payment's subscription is not the direct routes': a 404, as the reads answer.
  if (!subscription || owned) {
    throw notFound("Subscription");
  }
  return subscription;
}

/**
 * Collect: the subscription in the caller's project, and its plan's collector wallet in the
 * caller's wallet scope, refused before the Idempotency-Key is claimed or an attempt is written.
 */
export async function authorizeSubscriptionCollect(c: AppContext, input: AuthorizeInput) {
  const subscription = await authorizeExistingSubscription(c, input);
  const plan = await getPaymentSubscriptionsRepository(c).getPlanById({
    planId: subscription.plan_id,
    organizationId: subscription.organization_id,
    projectId: subscription.project_id,
  });
  if (!plan) {
    throw notFound("Subscription plan");
  }
  // A plan with no collector was never activated (or is a recurring payment's): the handler
  // refuses it before anything signs, so there is no wallet to check here.
  if (plan.puller_custody_wallet_id !== null) {
    assertCallerWalletInScope(getAuth(c), plan.puller_custody_wallet_id);
  }
  return subscription;
}

/**
 * Submit: the subscription in the caller's project and the prepared transaction under it, both
 * loaded before the Idempotency-Key replays, so a replay never answers for a build the caller
 * cannot reach.
 */
export async function authorizeSubscriptionPreparedTransaction(
  c: AppContext,
  input: AuthorizeInput
): Promise<{
  subscription: PaymentSubscriptionRow;
  build: PaymentSubscriptionPreparedTransactionRow;
}> {
  const subscription = await authorizeExistingSubscription(c, input);
  // SAFETY: mounted after validateParams with a schema that has `transactionId`.
  const { transactionId } = input.params as { transactionId: string };
  const build = await getPaymentSubscriptionsRepository(c).getPreparedTransactionById({
    id: transactionId,
    organizationId: subscription.organization_id,
    projectId: subscription.project_id,
    subscriptionId: subscription.id,
  });
  if (!build) {
    throw notFound("Prepared transaction");
  }
  return { subscription, build };
}

/** Subscription create: the plan and the counterparty it names, in the caller's project. */
export async function authorizeSubscriptionCreate(c: AppContext, input: AuthorizeInput) {
  const { planId, counterpartyId } = body<{ planId: string; counterpartyId: string }>(input);
  const auth = getAuth(c);
  const projectId = requireProjectId(c);
  const [plan, counterparty] = await Promise.all([
    getDirectPlanById(c, {
      planId,
      organizationId: auth.organizationId,
      projectId,
    }),
    getCounterpartiesRepository(c).getCounterpartyById({
      counterpartyId,
      organizationId: auth.organizationId,
      projectId,
      status: "any",
    }),
  ]);
  if (!plan) {
    throw notFound("Subscription plan");
  }
  if (!counterparty) {
    throw notFound("Counterparty");
  }
  return { plan, counterparty };
}

import type { PaymentRequestRow } from "@/db/repositories/payment-requests.repository";
import type { PaymentSubscriptionPlanRow } from "@/db/repositories/payment-subscriptions.repository";
import { createPaymentRequestsRepository } from "@/db/repositories/repository-factory";
import { getAuth, requireProjectId } from "@/lib/auth";
import { notFound, walletNotFound } from "@/lib/errors";
import { getRequestTenantScope } from "@/lib/tenant-scope";
import type { AuthorizeInput } from "@/middleware/authorize";
import { paymentRequestParamsSchema } from "@/routes/payments/payment-requests/schemas";
import {
  type AppContext,
  getCounterpartiesRepository,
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
 * The owner wallet and any puller wallet, each in the caller's project whatever
 * its status, so a foreign wallet is a 404 before the key. Whether it is active
 * is the handler's.
 */
async function authorizePlanWallets(
  c: AppContext,
  ownerWalletId: string,
  pullerWalletId: string | null | undefined
): Promise<void> {
  const walletIds =
    typeof pullerWalletId === "string" ? [ownerWalletId, pullerWalletId] : [ownerWalletId];
  const wallets = await Promise.all(
    walletIds.map((walletId) => findRetainedPaymentWalletByWalletId(c, walletId))
  );
  if (wallets.some((wallet) => wallet === null)) {
    throw walletNotFound();
  }
}

/** Plan create: the owner wallet and any puller wallet the body names. */
export async function authorizeSubscriptionPlanCreate(c: AppContext, input: AuthorizeInput) {
  const { ownerWalletId, pullerWalletId } = body<{
    ownerWalletId: string;
    pullerWalletId?: string;
  }>(input);
  await authorizePlanWallets(c, ownerWalletId, pullerWalletId);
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
  const { pullerWalletId } = body<{ pullerWalletId?: string | null }>(input);
  await authorizePlanWallets(c, plan.owner_wallet_id, pullerWalletId);
  return plan;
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

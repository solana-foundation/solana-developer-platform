import { generateProgramPlanId } from "@sdp/payments/recurring-payment-lifecycle";
import type {
  ListPaymentSubscriptionPlansResponse,
  PaymentSubscriptionPlan,
  PaymentSubscriptionPlanDestination,
  PaymentSubscriptionPlanResponse,
} from "@sdp/types/payments";
import { z } from "zod";
import type { PaymentSubscriptionPlanRow } from "@/db/repositories/payment-subscriptions.repository";
import { getAuth, requireProjectId } from "@/lib/auth";
import { resolveCreatorUserId } from "@/lib/creator";
import { AppError, badRequestParams, badRequestQuery, conflict } from "@/lib/errors";
import { created, success } from "@/lib/response";
import { getAuthorized } from "@/middleware/authorize";
import type { ValidatedBodyContext } from "@/middleware/validate";
import { getDirectPlanById } from "@/routes/payments/access";
import { type AppContext, getPaymentSubscriptionsRepository } from "@/routes/payments/context";
import { resolveScope, resolveWallet } from "@/routes/payments/wallets";
import { normalizePaymentToken } from "@/services/payment-operation.service";
import { resolveSolanaCounterpartyAccount } from "@/services/payments/counterparty-account-resolution";
import { assertSubscriptionTokenMint } from "@/services/payments/recurring-payments/shared";
import {
  ACTIVATION_CLAIM_TTL_MS,
  activateSubscriptionPlan,
} from "@/services/payments/subscriptions/plan-activation";
import { parseStaticPaymentAmount } from "@/services/payments/token-amount";
import {
  type activateSubscriptionPlanSchema,
  type createSubscriptionPlanSchema,
  listSubscriptionPlansQuerySchema,
  type SubscriptionPlanDestinationInput,
  subscriptionPlanIdParamsSchema,
  type updateSubscriptionPlanSchema,
} from "./schemas";

function mapDestination(
  row: PaymentSubscriptionPlanRow
): PaymentSubscriptionPlanDestination | null {
  if (row.destination_counterparty_account_id !== null) {
    return {
      type: "counterparty_account",
      counterpartyAccountId: row.destination_counterparty_account_id,
    };
  }
  if (row.destination_wallet_id !== null) {
    return { type: "wallet", walletId: row.destination_wallet_id };
  }
  return null;
}

function mapPlan(row: PaymentSubscriptionPlanRow): PaymentSubscriptionPlan {
  return {
    id: row.id,
    organizationId: row.organization_id,
    projectId: row.project_id,
    ownerWalletId: row.owner_wallet_id,
    ownerAddress: row.owner_address,
    token: row.token,
    amount: row.amount,
    periodHours: row.period_hours,
    programPlanId: row.program_plan_id,
    planPda: row.plan_pda,
    destinationAddress: row.destination_address,
    pullerWalletId: row.puller_wallet_id,
    pullerAddress: row.puller_address,
    metadataUri: row.metadata_uri,
    status: row.status,
    destination: mapDestination(row),
    activatedAt: row.activated_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Resolves a plan's destination to its address-book entry and address: an active counterparty's
 * Solana account, or one of the project's wallets (the route's authorize step checked access).
 */
async function resolvePlanDestination(
  c: AppContext,
  destination: SubscriptionPlanDestinationInput
): Promise<{ address: string; counterpartyAccountId: string | null; walletId: string | null }> {
  if (destination.type === "wallet") {
    const wallet = resolveWallet((await resolveScope(c)).wallets, destination.walletId);
    return { address: wallet.publicKey, counterpartyAccountId: null, walletId: wallet.walletId };
  }
  const resolved = await resolveSolanaCounterpartyAccount({
    env: c.env,
    organizationId: getAuth(c).organizationId,
    projectId: requireProjectId(c),
    counterpartyId: destination.counterpartyId,
    counterpartyAccountId: destination.counterpartyAccountId,
    use: {
      subject: "making it a plan's destination",
      requirement: "A plan's destination must be a crypto_wallet counterparty account",
    },
  });
  return {
    address: resolved.destinationAddress,
    counterpartyAccountId: resolved.account.id,
    walletId: null,
  };
}

async function resolvePullerWalletAddress(
  c: AppContext,
  pullerWalletId: string | null | undefined
): Promise<{
  pullerWalletId: string | null | undefined;
  pullerAddress: string | null | undefined;
}> {
  if (pullerWalletId === undefined) {
    return { pullerWalletId: undefined, pullerAddress: undefined };
  }
  if (pullerWalletId === null) {
    return { pullerWalletId: null, pullerAddress: null };
  }

  // The route's authorize step checked the credential's access to the puller wallet.
  const scope = await resolveScope(c);
  const wallet = resolveWallet(scope.wallets, pullerWalletId);
  return { pullerWalletId: wallet.walletId, pullerAddress: wallet.publicKey };
}

export const createSubscriptionPlan = async (
  c: ValidatedBodyContext<typeof createSubscriptionPlanSchema>
) => {
  const projectId = requireProjectId(c);
  const body = c.req.valid("json");

  // The route's authorize step checked the credential's access to every wallet the body names.
  const scope = await resolveScope(c);
  const ownerWallet = resolveWallet(scope.wallets, body.ownerWalletId);
  const token = assertSubscriptionTokenMint(normalizePaymentToken(body.token));
  await parseStaticPaymentAmount(body.amount, token);

  const [puller, destination] = await Promise.all([
    resolvePullerWalletAddress(c, body.pullerWalletId),
    body.destination ? resolvePlanDestination(c, body.destination) : null,
  ]);
  const now = new Date().toISOString();
  const createdBy = await resolveCreatorUserId(c);

  const plan = await getPaymentSubscriptionsRepository(c).createPlan({
    recurringOwned: false,
    id: `psp_${crypto.randomUUID()}`,
    organizationId: scope.auth.organizationId,
    projectId,
    ownerWalletId: ownerWallet.walletId,
    ownerAddress: ownerWallet.publicKey,
    token,
    amount: body.amount,
    periodHours: body.periodHours,
    programPlanId: generateProgramPlanId(),
    planPda: null,
    destinationAddress: destination?.address ?? null,
    destinationCounterpartyAccountId: destination?.counterpartyAccountId ?? null,
    destinationWalletId: destination?.walletId ?? null,
    pullerWalletId: puller.pullerWalletId ?? null,
    pullerAddress: puller.pullerAddress ?? null,
    metadataUri: body.metadataUri ?? null,
    status: "draft",
    createdBy,
    createdAt: now,
    updatedAt: now,
  });

  if (!plan) {
    throw new AppError("CONFLICT", "Subscription plan already exists");
  }

  const response: PaymentSubscriptionPlanResponse = { subscriptionPlan: mapPlan(plan) };
  return created(c, response);
};

export const listSubscriptionPlans = async (c: AppContext) => {
  const auth = getAuth(c);
  const projectId = requireProjectId(c);
  const parsed = listSubscriptionPlansQuerySchema.safeParse(c.req.query());

  if (!parsed.success) {
    throw badRequestQuery({ errors: z.treeifyError(parsed.error) });
  }

  const { page, pageSize, status } = parsed.data;
  const repo = getPaymentSubscriptionsRepository(c);
  const { rows, total } = await repo.listPlans({
    organizationId: auth.organizationId,
    projectId,
    status,
    directOnly: true,
    limit: pageSize,
    offset: (page - 1) * pageSize,
  });

  const response: ListPaymentSubscriptionPlansResponse = {
    subscriptionPlans: rows.map(mapPlan),
    total,
    page,
    pageSize,
  };

  return success(c, response);
};

export const getSubscriptionPlan = async (c: AppContext) => {
  const auth = getAuth(c);
  const projectId = requireProjectId(c);
  const params = subscriptionPlanIdParamsSchema.safeParse(c.req.param());

  if (!params.success) {
    throw badRequestParams();
  }

  const plan = await getDirectPlanById(c, {
    planId: params.data.planId,
    organizationId: auth.organizationId,
    projectId,
  });

  if (!plan) {
    throw new AppError("NOT_FOUND", "Subscription plan not found");
  }

  const response: PaymentSubscriptionPlanResponse = { subscriptionPlan: mapPlan(plan) };
  return success(c, response);
};

export const updateSubscriptionPlan = async (
  c: ValidatedBodyContext<typeof updateSubscriptionPlanSchema>
) => {
  const body = c.req.valid("json");
  const repo = getPaymentSubscriptionsRepository(c);
  // Loaded in the project, its wallets' access checked, by the route's authorize step.
  const existing = getAuthorized<PaymentSubscriptionPlanRow>(c);
  const key = {
    planId: existing.id,
    organizationId: existing.organization_id,
    projectId: existing.project_id,
  };
  if (await repo.isRecurringPaymentPlan(key)) {
    throw conflict("A recurring payment uses this plan; change it through the recurring payment");
  }

  if (body.status === "archived") {
    if (existing.status === "archived") {
      return success(c, { subscriptionPlan: mapPlan(existing) });
    }
    const now = new Date();
    const claimStaleBefore = new Date(now.getTime() - ACTIVATION_CLAIM_TTL_MS);
    const activating =
      existing.status === "draft" &&
      (existing.activation_signature !== null ||
        (existing.activation_claimed_at !== null &&
          Date.parse(existing.activation_claimed_at) >= claimStaleBefore.getTime()));
    if (activating) {
      throw conflict("This plan is being activated. Retry once that activation settles.");
    }
    const archived = await repo.archivePlan({
      ...key,
      updatedAt: now.toISOString(),
      claimStaleBefore: claimStaleBefore.toISOString(),
    });
    if (!archived) {
      throw conflict("Subscription plan changed concurrently");
    }
    const response: PaymentSubscriptionPlanResponse = { subscriptionPlan: mapPlan(archived) };
    return success(c, response);
  }

  if (existing.status !== "draft") {
    throw conflict("Only a draft plan can change; archive it and create a new one instead");
  }
  // The plan's owner must still be one of the project's wallets.
  resolveWallet((await resolveScope(c)).wallets, existing.owner_wallet_id);

  const [puller, destination] = await Promise.all([
    resolvePullerWalletAddress(c, body.pullerWalletId),
    body.destination ? resolvePlanDestination(c, body.destination) : body.destination,
  ]);
  const updated = await repo.updateDraftPlan({
    ...key,
    destination,
    pullerWalletId: puller.pullerWalletId,
    pullerAddress: puller.pullerAddress,
    metadataUri: body.metadataUri,
    updatedAt: new Date().toISOString(),
  });
  if (!updated) {
    throw conflict("Subscription plan changed concurrently");
  }

  const response: PaymentSubscriptionPlanResponse = { subscriptionPlan: mapPlan(updated) };
  return success(c, response);
};

/**
 * Creates the plan on chain, signed by its owner wallet, and makes it `active` once SDP reads it
 * back with the row's terms (PRO-2493). Safe to retry: an active plan answers as it is, and a
 * send that may have landed is settled before another is made.
 */
export const activateSubscriptionPlanRoute = async (
  c: ValidatedBodyContext<typeof activateSubscriptionPlanSchema>
) => {
  const plan = getAuthorized<PaymentSubscriptionPlanRow>(c);
  const { wallets } = await resolveScope(c);
  const ownerWallet = resolveWallet(wallets, plan.owner_wallet_id);
  // The collector must still be one of the project's active wallets.
  const pullerWallet =
    plan.puller_wallet_id === null ? null : resolveWallet(wallets, plan.puller_wallet_id);
  const activated = await activateSubscriptionPlan({
    env: c.env,
    repo: getPaymentSubscriptionsRepository(c),
    plan,
    ownerWallet,
    pullerWallet,
  });
  const response: PaymentSubscriptionPlanResponse = { subscriptionPlan: mapPlan(activated) };
  return success(c, response);
};

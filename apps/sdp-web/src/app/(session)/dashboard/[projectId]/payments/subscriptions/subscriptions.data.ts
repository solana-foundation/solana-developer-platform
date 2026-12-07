import {
  PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_STATUSES,
  PAYMENT_SUBSCRIPTION_PLAN_STATUSES,
  PAYMENT_SUBSCRIPTION_STATUSES,
  type PaymentSubscription,
  type PaymentSubscriptionCollectionAttempt,
  type PaymentSubscriptionPlan,
  type PaymentSubscriptionStatus,
  paymentSubscriptionCollectionAttemptMetadataSchema,
} from "@sdp/types/payments";
import { z } from "zod";
import {
  getPaymentApiError,
  parsePaymentApiErrorText,
} from "@/app/(session)/dashboard/[projectId]/payments/payment-api-errors";
import type { MessageKey } from "@/i18n/messages";
import type { TranslationValues } from "@/i18n/translate";
import { dashboardRequest } from "@/lib/dashboard-fetch";
import {
  canonicalDecimalAmount,
  IdempotencyOutcomeUnknownError,
  uncertainMoneyAnswerMessage,
} from "@/lib/idempotency";
import type { SdpApiClient } from "@/lib/sdp-api";
import type { SubscriptionMerchantAction } from "./subscription-merchant-actions";

type Translate = (key: MessageKey, values?: TranslationValues) => string;

/** Plans are read in pages this size until every plan is read: the page lists them all at once. */
const PLANS_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 100;
export const SUBSCRIPTIONS_LIST_DEFAULT_PAGE_SIZE = 25;
const COLLECTION_ATTEMPTS_PAGE_SIZE = 25;

export type SubscriptionsFetchResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number | null; error: string };

const planDestinationSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("counterparty_account"), counterpartyAccountId: z.string() }),
  z.object({ type: z.literal("wallet"), walletId: z.string() }),
]);

const subscriptionPlanSchema = z.object({
  id: z.string(),
  organizationId: z.string(),
  projectId: z.string(),
  ownerWalletId: z.string(),
  ownerAddress: z.string(),
  token: z.string(),
  amount: z.string(),
  periodHours: z.number(),
  programPlanId: z.string(),
  planPda: z.string().nullable(),
  destinationAddress: z.string().nullable(),
  pullerWalletId: z.string().nullable(),
  pullerAddress: z.string().nullable(),
  metadataUri: z.string().nullable(),
  status: z.enum(PAYMENT_SUBSCRIPTION_PLAN_STATUSES),
  destination: planDestinationSchema.nullable(),
  activatedAt: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
}) satisfies z.ZodType<PaymentSubscriptionPlan>;

const subscriptionSchema = z.object({
  id: z.string(),
  organizationId: z.string(),
  projectId: z.string(),
  planId: z.string(),
  counterpartyId: z.string(),
  subscriberAddress: z.string(),
  subscriberTokenAccount: z.string().nullable(),
  subscriptionPda: z.string().nullable(),
  subscriptionAuthorityAddress: z.string().nullable(),
  authorizationSignature: z.string().nullable(),
  status: z.enum(PAYMENT_SUBSCRIPTION_STATUSES),
  currentPeriodStartAt: z.string().nullable(),
  nextCollectionDueAt: z.string().nullable(),
  cancelAt: z.string().nullable(),
  canceledAt: z.string().nullable(),
  pausedReason: z
    .enum([
      "failed_attempts",
      "custody_policy_refused",
      "custody_approval_required",
      "destination_unavailable",
    ])
    .nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
}) satisfies z.ZodType<PaymentSubscription>;

const collectionAttemptSchema = z.object({
  id: z.string(),
  organizationId: z.string(),
  projectId: z.string(),
  subscriptionId: z.string(),
  transferId: z.string().nullable(),
  token: z.string(),
  amount: z.string(),
  dueAt: z.string(),
  attemptedAt: z.string().nullable(),
  status: z.enum(PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_STATUSES),
  signature: z.string().nullable(),
  error: z.string().nullable(),
  metadata: paymentSubscriptionCollectionAttemptMetadataSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
}) satisfies z.ZodType<PaymentSubscriptionCollectionAttempt>;

const pageFields = { total: z.number(), page: z.number(), pageSize: z.number() };
const planListSchema = z.object({
  subscriptionPlans: z.array(subscriptionPlanSchema),
  ...pageFields,
});
const planResponseSchema = z.object({ subscriptionPlan: subscriptionPlanSchema });
const subscriptionListSchema = z.object({
  subscriptions: z.array(subscriptionSchema),
  ...pageFields,
});
const subscriptionResponseSchema = z.object({ subscription: subscriptionSchema });
const collectionAttemptListSchema = z.object({
  collectionAttempts: z.array(collectionAttemptSchema),
  ...pageFields,
});
export const SUBSCRIPTION_COLLECT_OUTCOMES = [
  "collected",
  "already_collected",
  "skipped",
  "ended",
  "failed",
] as const;
export type SubscriptionCollectOutcome = (typeof SUBSCRIPTION_COLLECT_OUTCOMES)[number];
const collectResponseSchema = z.object({
  subscription: subscriptionSchema,
  collectionAttempt: collectionAttemptSchema.nullable(),
  outcome: z.enum(SUBSCRIPTION_COLLECT_OUTCOMES),
});

const apiErrorEnvelopeSchema = z.object({
  error: z.union([z.string(), z.object({ message: z.string(), code: z.string().optional() })]),
  message: z.string().optional(),
});

function envelope<T extends z.ZodType>(dataSchema: T) {
  return z.object({ data: dataSchema });
}

function dashboardEnvelope<T extends z.ZodType>(dataSchema: T) {
  return z.union([z.object({ data: dataSchema }), apiErrorEnvelopeSchema]);
}

// ---------------------------------------------------------------------------
// List state (URL)
// ---------------------------------------------------------------------------

export interface SubscriptionsListState {
  page: number;
  pageSize: number;
  status: PaymentSubscriptionStatus | null;
}

function firstParamValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function parseListInteger(value: string | undefined, fallback: number): number {
  if (value === undefined || !/^\d+$/.test(value)) return fallback;
  const parsed = Number(value);
  return parsed > 0 ? parsed : fallback;
}

/** The subscriptions list's page, page size and status filter, from the page's search params. */
export function parseSubscriptionsListParams(
  params: Record<string, string | string[] | undefined>
): SubscriptionsListState {
  const status = z.enum(PAYMENT_SUBSCRIPTION_STATUSES).safeParse(firstParamValue(params.status));
  return {
    page: parseListInteger(firstParamValue(params.page), 1),
    pageSize: Math.min(
      parseListInteger(firstParamValue(params.pageSize), SUBSCRIPTIONS_LIST_DEFAULT_PAGE_SIZE),
      MAX_PAGE_SIZE
    ),
    status: status.success ? status.data : null,
  };
}

export function buildSubscriptionsQuery(state: SubscriptionsListState): URLSearchParams {
  const query = new URLSearchParams({ page: String(state.page), pageSize: String(state.pageSize) });
  if (state.status !== null) query.set("status", state.status);
  return query;
}

// ---------------------------------------------------------------------------
// What the page offers
// ---------------------------------------------------------------------------

/**
 * Whether a plan is a direct one (PRO-2493) rather than the plan behind a recurring payment. A
 * recurring payment's plan names its address with no address-book entry; a direct plan's address
 * always comes from its entry, so it has neither or both.
 */
export function isDirectSubscriptionPlan(
  plan: Pick<PaymentSubscriptionPlan, "destination" | "destinationAddress">
): boolean {
  return plan.destination !== null || plan.destinationAddress === null;
}

/**
 * The page's plans and subscriptions without a recurring payment's: those are managed on its
 * schedule, and the API refuses to activate, archive or collect them directly.
 */
export function directSubscriptionRows(
  plans: readonly PaymentSubscriptionPlan[],
  subscriptions: readonly PaymentSubscription[]
): { plans: PaymentSubscriptionPlan[]; subscriptions: PaymentSubscription[] } {
  const recurringPlanIds = new Set(
    plans.filter((plan) => !isDirectSubscriptionPlan(plan)).map((plan) => plan.id)
  );
  return {
    plans: plans.filter((plan) => !recurringPlanIds.has(plan.id)),
    subscriptions: subscriptions.filter(
      (subscription) => !recurringPlanIds.has(subscription.planId)
    ),
  };
}

/** Activate is a draft's; archive is any plan's that is not archived yet. */
export function subscriptionPlanActions(plan: Pick<PaymentSubscriptionPlan, "status">): {
  activate: boolean;
  archive: boolean;
} {
  return { activate: plan.status === "draft", archive: plan.status !== "archived" };
}

/**
 * The merchant actions a subscription's state allows, as the API decides them: collect once a
 * period is due on a live subscription (an ending one still owes its last period), unpause a
 * paused one, and stop anything not already over. Collect and unpause need the plan active: the
 * API refuses to collect on any other plan, so unpausing onto one would collect nothing.
 */
export function subscriptionMerchantActions(
  subscription: Pick<PaymentSubscription, "status" | "nextCollectionDueAt">,
  plan: Pick<PaymentSubscriptionPlan, "status">,
  now: number
): SubscriptionMerchantAction[] {
  const actions: SubscriptionMerchantAction[] = [];
  const planActive = plan.status === "active";
  const due =
    subscription.nextCollectionDueAt !== null &&
    Date.parse(subscription.nextCollectionDueAt) <= now;
  if (
    planActive &&
    (subscription.status === "active" || subscription.status === "canceling") &&
    due
  ) {
    actions.push("collect");
  }
  if (planActive && subscription.status === "paused") actions.push("unpause");
  if (subscription.status !== "canceled" && subscription.status !== "expired") {
    actions.push("cancel");
  }
  return actions;
}

/** The newest attempt, by when it was due, then when it was written. */
export function latestCollectionAttempt(
  attempts: readonly PaymentSubscriptionCollectionAttempt[]
): PaymentSubscriptionCollectionAttempt | null {
  let latest: PaymentSubscriptionCollectionAttempt | null = null;
  for (const attempt of attempts) {
    if (
      latest === null ||
      attempt.dueAt > latest.dueAt ||
      (attempt.dueAt === latest.dueAt && attempt.createdAt > latest.createdAt)
    ) {
      latest = attempt;
    }
  }
  return latest;
}

// ---------------------------------------------------------------------------
// Destinations
// ---------------------------------------------------------------------------

export interface SubscriptionWalletView {
  walletId: string;
  publicKey: string;
  label: string | null;
}

export interface SubscriptionCounterpartyAccountView {
  counterpartyId: string;
  counterpartyAccountId: string;
  name: string;
  address: string;
  label: string | null;
}

export type SubscriptionPlanDestinationView =
  | { kind: "wallet"; label: string; address: string | null }
  | { kind: "counterparty_account"; label: string; address: string | null }
  | { kind: "none" };

function shortAddress(address: string): string {
  return address.length <= 12 ? address : `${address.slice(0, 4)}…${address.slice(-4)}`;
}

/**
 * Where a plan pays, named from the project's address book: the wallet's label, or the contact's
 * name and account label. An entry the page could not read falls back to the address the plan
 * stored.
 */
export function subscriptionPlanDestinationView(
  plan: Pick<PaymentSubscriptionPlan, "destination" | "destinationAddress">,
  wallets: readonly SubscriptionWalletView[],
  accounts: readonly SubscriptionCounterpartyAccountView[]
): SubscriptionPlanDestinationView {
  const { destination, destinationAddress } = plan;
  if (destination === null) {
    return destinationAddress === null
      ? { kind: "none" }
      : { kind: "wallet", label: shortAddress(destinationAddress), address: destinationAddress };
  }
  if (destination.type === "wallet") {
    const wallet = wallets.find((entry) => entry.walletId === destination.walletId);
    return {
      kind: "wallet",
      label: wallet
        ? (wallet.label ?? shortAddress(wallet.publicKey))
        : destinationAddress === null
          ? destination.walletId
          : shortAddress(destinationAddress),
      address: wallet?.publicKey ?? destinationAddress,
    };
  }
  const account = accounts.find(
    (entry) => entry.counterpartyAccountId === destination.counterpartyAccountId
  );
  return {
    kind: "counterparty_account",
    label: account
      ? account.label
        ? `${account.name} · ${account.label}`
        : account.name
      : destinationAddress === null
        ? destination.counterpartyAccountId
        : shortAddress(destinationAddress),
    address: account?.address ?? destinationAddress,
  };
}

// ---------------------------------------------------------------------------
// Create a draft plan
// ---------------------------------------------------------------------------

export type SubscriptionPlanDestinationKind = "wallet" | "counterparty_account";

export interface SubscriptionPlanDraftFields {
  ownerWalletId: string;
  pullerWalletId: string;
  token: string;
  amount: string;
  periodHours: string;
  destinationKind: SubscriptionPlanDestinationKind;
  destinationWalletId: string;
  /** The account picked, which names its counterparty. */
  destinationCounterpartyAccountId: string;
}

export interface CreateSubscriptionPlanBody {
  ownerWalletId: string;
  token: string;
  amount: string;
  periodHours: number;
  destination:
    | { type: "wallet"; walletId: string }
    | { type: "counterparty_account"; counterpartyId: string; counterpartyAccountId: string };
  pullerWalletId: string;
}

export type SubscriptionPlanDraftError =
  | "ownerWallet"
  | "pullerWallet"
  | "token"
  | "amount"
  | "periodHours"
  | "destination";

const AMOUNT_PATTERN = /^(?:0|[1-9]\d*)(?:\.\d{1,9})?$/;
const MAX_PERIOD_HOURS = 24 * 365;

/**
 * The create body for the draft the form describes, or the first field it is missing. The
 * collecting wallet is required and must not be the owner: the owner stays approved by people,
 * while the collecting wallet signs each period on a standing custody rule.
 */
export function buildCreateSubscriptionPlanBody(
  fields: SubscriptionPlanDraftFields,
  accounts: readonly SubscriptionCounterpartyAccountView[]
):
  | { ok: true; body: CreateSubscriptionPlanBody }
  | { ok: false; error: SubscriptionPlanDraftError } {
  if (!fields.ownerWalletId) return { ok: false, error: "ownerWallet" };
  if (!fields.pullerWalletId || fields.pullerWalletId === fields.ownerWalletId) {
    return { ok: false, error: "pullerWallet" };
  }
  if (!fields.token) return { ok: false, error: "token" };
  const amount = fields.amount.trim();
  if (!AMOUNT_PATTERN.test(amount) || !/[1-9]/.test(amount)) return { ok: false, error: "amount" };
  const periodText = fields.periodHours.trim();
  const periodHours = /^\d+$/.test(periodText) ? Number(periodText) : Number.NaN;
  if (!Number.isInteger(periodHours) || periodHours < 1 || periodHours > MAX_PERIOD_HOURS) {
    return { ok: false, error: "periodHours" };
  }
  let destination: CreateSubscriptionPlanBody["destination"];
  if (fields.destinationKind === "wallet") {
    if (!fields.destinationWalletId) return { ok: false, error: "destination" };
    destination = { type: "wallet", walletId: fields.destinationWalletId };
  } else {
    const account = accounts.find(
      (entry) => entry.counterpartyAccountId === fields.destinationCounterpartyAccountId
    );
    if (!account) return { ok: false, error: "destination" };
    destination = {
      type: "counterparty_account",
      counterpartyId: account.counterpartyId,
      counterpartyAccountId: account.counterpartyAccountId,
    };
  }
  return {
    ok: true,
    body: {
      ownerWalletId: fields.ownerWalletId,
      token: fields.token,
      amount: canonicalDecimalAmount(amount),
      periodHours,
      destination,
      pullerWalletId: fields.pullerWalletId,
    },
  };
}

// ---------------------------------------------------------------------------
// Server reads (page loaders)
// ---------------------------------------------------------------------------

async function readServer<T>(
  request: SdpApiClient["request"],
  path: string,
  schema: z.ZodType<{ data: T }>,
  fallback: string
): Promise<SubscriptionsFetchResult<T>> {
  try {
    const response = await request(path);
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: parsePaymentApiErrorText(await response.text()),
      };
    }
    return { ok: true, data: schema.parse(await response.json()).data };
  } catch (error) {
    return { ok: false, status: null, error: error instanceof Error ? error.message : fallback };
  }
}

function fetchSubscriptionPlansPage(request: SdpApiClient["request"], page: number, t: Translate) {
  return readServer(
    request,
    `/v1/payments/subscription-plans?page=${page}&pageSize=${PLANS_PAGE_SIZE}`,
    envelope(planListSchema),
    t("DashboardPayments.subscriptions.unableToLoadPlans")
  );
}

/**
 * Every plan in the project, read in pages of 100 and listed together, with the API's total.
 * A page that fails fails the whole read, so the page never shows part of the list as all of it.
 */
export async function fetchSubscriptionPlans(
  request: SdpApiClient["request"],
  t: Translate
): Promise<
  SubscriptionsFetchResult<{ subscriptionPlans: PaymentSubscriptionPlan[]; total: number }>
> {
  const first = await fetchSubscriptionPlansPage(request, 1, t);
  if (!first.ok) return first;
  const pageCount = Math.ceil(first.data.total / PLANS_PAGE_SIZE);
  const rest = await Promise.all(
    Array.from({ length: Math.max(0, pageCount - 1) }, (_, index) =>
      fetchSubscriptionPlansPage(request, index + 2, t)
    )
  );
  const subscriptionPlans: PaymentSubscriptionPlan[] = [...first.data.subscriptionPlans];
  for (const result of rest) {
    if (!result.ok) return result;
    subscriptionPlans.push(...result.data.subscriptionPlans);
  }
  // Pages are offsets into a list ordered by creation time, so a plan created between two reads
  // can appear on both; keep its first copy.
  const seen = new Set<string>();
  return {
    ok: true,
    data: {
      subscriptionPlans: subscriptionPlans.filter((plan) => {
        if (seen.has(plan.id)) return false;
        seen.add(plan.id);
        return true;
      }),
      total: first.data.total,
    },
  };
}

export function fetchSubscriptionPlanById(
  request: SdpApiClient["request"],
  planId: string,
  t: Translate
) {
  return readServer(
    request,
    `/v1/payments/subscription-plans/${encodeURIComponent(planId)}`,
    envelope(planResponseSchema),
    t("DashboardPayments.subscriptions.unableToLoadPlans")
  );
}

export function fetchSubscriptions(
  request: SdpApiClient["request"],
  state: SubscriptionsListState,
  t: Translate
) {
  return readServer(
    request,
    `/v1/payments/subscriptions?${buildSubscriptionsQuery(state).toString()}`,
    envelope(subscriptionListSchema),
    t("DashboardPayments.subscriptions.unableToLoadSubscriptions")
  );
}

export function fetchSubscriptionById(
  request: SdpApiClient["request"],
  subscriptionId: string,
  t: Translate
) {
  return readServer(
    request,
    `/v1/payments/subscriptions/${encodeURIComponent(subscriptionId)}`,
    envelope(subscriptionResponseSchema),
    t("DashboardPayments.subscriptions.unableToLoadSubscriptions")
  );
}

export function fetchSubscriptionCollectionAttempts(
  request: SdpApiClient["request"],
  subscriptionId: string,
  t: Translate
) {
  return readServer(
    request,
    `/v1/payments/subscriptions/${encodeURIComponent(
      subscriptionId
    )}/collection-attempts?page=1&pageSize=${COLLECTION_ATTEMPTS_PAGE_SIZE}`,
    envelope(collectionAttemptListSchema),
    t("DashboardPayments.subscriptions.unableToLoadAttempts")
  );
}

// ---------------------------------------------------------------------------
// Browser mutations (through the dashboard backend, keyed per user action)
// ---------------------------------------------------------------------------

async function readDashboardAnswer<T>(
  response: Response,
  schema: z.ZodType<{ data: T } | z.infer<typeof apiErrorEnvelopeSchema>>,
  fallback: string,
  t: Translate
): Promise<T> {
  const body = schema.parse(await response.json());
  if (!response.ok) {
    const code =
      "error" in body && typeof body.error === "object" ? (body.error.code ?? null) : null;
    const uncertain = uncertainMoneyAnswerMessage({
      status: response.status,
      replayed: false,
      code,
    });
    if (uncertain !== null) throw new IdempotencyOutcomeUnknownError(t(uncertain));
    throw new Error(getPaymentApiError(body, `${fallback} (${response.status}).`));
  }
  if (!("data" in body)) throw new Error(fallback);
  return body.data;
}

function post(path: string, method: "POST" | "PATCH", body: unknown): Promise<Response> {
  return dashboardRequest(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const PLANS_PATH = "/api/dashboard/payments/subscription-plans";
const SUBSCRIPTIONS_PATH = "/api/dashboard/payments/subscriptions";

export async function createSubscriptionPlan(
  body: CreateSubscriptionPlanBody,
  t: Translate
): Promise<PaymentSubscriptionPlan> {
  const data = await readDashboardAnswer(
    await post(PLANS_PATH, "POST", body),
    dashboardEnvelope(planResponseSchema),
    t("DashboardPayments.subscriptions.createPlanFailed"),
    t
  );
  return data.subscriptionPlan;
}

export async function activateSubscriptionPlan(
  planId: string,
  t: Translate
): Promise<PaymentSubscriptionPlan> {
  const data = await readDashboardAnswer(
    await post(`${PLANS_PATH}/${encodeURIComponent(planId)}/activate`, "POST", {}),
    dashboardEnvelope(planResponseSchema),
    t("DashboardPayments.subscriptions.activateFailed"),
    t
  );
  return data.subscriptionPlan;
}

export async function archiveSubscriptionPlan(
  planId: string,
  t: Translate
): Promise<PaymentSubscriptionPlan> {
  const data = await readDashboardAnswer(
    await post(`${PLANS_PATH}/${encodeURIComponent(planId)}`, "PATCH", { status: "archived" }),
    dashboardEnvelope(planResponseSchema),
    t("DashboardPayments.subscriptions.archiveFailed"),
    t
  );
  return data.subscriptionPlan;
}

/** Collect answers with what the pull did; cancel and unpause answer with the subscription. */
export async function runSubscriptionAction(
  subscriptionId: string,
  action: SubscriptionMerchantAction,
  t: Translate
): Promise<{ subscription: PaymentSubscription; outcome: SubscriptionCollectOutcome | null }> {
  const response = await post(
    `${SUBSCRIPTIONS_PATH}/${encodeURIComponent(subscriptionId)}/${action}`,
    "POST",
    {}
  );
  const fallback = t("DashboardPayments.subscriptions.actionFailed");
  if (action === "collect") {
    const data = await readDashboardAnswer(
      response,
      dashboardEnvelope(collectResponseSchema),
      fallback,
      t
    );
    return { subscription: data.subscription, outcome: data.outcome };
  }
  const data = await readDashboardAnswer(
    response,
    dashboardEnvelope(subscriptionResponseSchema),
    fallback,
    t
  );
  return { subscription: data.subscription, outcome: null };
}

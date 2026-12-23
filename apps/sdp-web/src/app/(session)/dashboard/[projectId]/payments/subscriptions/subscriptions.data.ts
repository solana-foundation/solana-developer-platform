import {
  isDirectSubscriptionCollectible,
  isPaymentSubscriptionPlanTransition,
  isTerminalPaymentSubscriptionStatus,
  PAYMENT_SUBSCRIPTION_COLLECT_OUTCOMES,
  PAYMENT_SUBSCRIPTION_COLLECTION_ATTEMPT_STATUSES,
  PAYMENT_SUBSCRIPTION_PAUSE_REASONS,
  PAYMENT_SUBSCRIPTION_PLAN_STATUSES,
  PAYMENT_SUBSCRIPTION_STATUSES,
  type PaymentSubscription,
  type PaymentSubscriptionCollectionAttempt,
  type PaymentSubscriptionCollectOutcome,
  type PaymentSubscriptionPlan,
  type PaymentSubscriptionStatus,
  paymentSubscriptionCollectionAttemptMetadataSchema,
} from "@sdp/types/payments";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import { z } from "zod";
import {
  getPaymentApiError,
  parsePaymentApiErrorText,
} from "@/app/(session)/dashboard/[projectId]/payments/payment-api-errors";
import { shortenAddress } from "@/app/(session)/dashboard/[projectId]/payments/payments-overview.utils";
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
export const COLLECTION_ATTEMPTS_PAGE_SIZE = 25;

/** The collection history page a detail URL names (`?attempts=2`); page 1 when it names none. */
export function parseCollectionAttemptsPage(
  params: Record<string, string | string[] | undefined>
): number {
  const parsed = z.coerce.number().int().min(1).safeParse(params.attempts);
  return parsed.success ? parsed.data : 1;
}

/** A read's outcome: its data, or the status and message it failed with. */
function subscriptionsFetchResultSchema<Data extends z.ZodType>(data: Data) {
  return z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), data }),
    z.object({ ok: z.literal(false), status: z.number().nullable(), error: z.string() }),
  ]);
}

export type SubscriptionsFetchResult<T> = z.infer<
  ReturnType<typeof subscriptionsFetchResultSchema<z.ZodType<T>>>
>;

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
  pausedReason: z.enum(PAYMENT_SUBSCRIPTION_PAUSE_REASONS).nullable(),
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
export type SubscriptionCollectOutcome = PaymentSubscriptionCollectOutcome;
const collectResponseSchema = z.object({
  subscription: subscriptionSchema,
  collectionAttempt: collectionAttemptSchema.nullable(),
  outcome: z.enum(PAYMENT_SUBSCRIPTION_COLLECT_OUTCOMES),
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

/** A search param's first value: a repeated param (`?page=2&page=3`) reads as its first. */
function firstParamValue<T extends z.ZodType>(schema: T) {
  return z.preprocess((value) => (Array.isArray(value) ? value[0] : value), schema);
}

const listIntegerSchema = z
  .string()
  .regex(/^\d+$/)
  .pipe(z.coerce.number<string>().int().positive());

/** A page link's page, page size and status; anything it does not recognize reads as unset. */
const subscriptionsListQuerySchema = z.object({
  page: firstParamValue(listIntegerSchema).catch(1),
  pageSize: firstParamValue(listIntegerSchema)
    .catch(SUBSCRIPTIONS_LIST_DEFAULT_PAGE_SIZE)
    .transform((pageSize) => Math.min(pageSize, MAX_PAGE_SIZE)),
  status: firstParamValue(z.enum(PAYMENT_SUBSCRIPTION_STATUSES)).nullable().catch(null),
}) satisfies z.ZodType<SubscriptionsListState>;

/** The subscriptions list's page, page size and status filter, from the page's search params. */
export function parseSubscriptionsListParams(
  params: Record<string, string | string[] | undefined>
): SubscriptionsListState {
  return subscriptionsListQuerySchema.parse(params);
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
 * Activate is a draft's; archive is any plan's the plan table lets archive, so not one an
 * activation holds (`activating`, `activation_sent`) and not one already archived. The
 * reconciler settles a held plan, and returns one it cannot settle to `draft`, where activate is
 * offered again.
 */
export function subscriptionPlanActions(plan: Pick<PaymentSubscriptionPlan, "status">): {
  activate: boolean;
  archive: boolean;
} {
  return {
    activate: plan.status === "draft",
    archive: isPaymentSubscriptionPlanTransition(plan.status, "archived"),
  };
}

/**
 * The merchant actions a subscription's state allows, as the API decides them: collect once a
 * period is due on a live subscription (an ending one still owes its last period), unpause a
 * paused one, and stop anything not already over. Collect and unpause need the plan active: the
 * API refuses to collect on any other plan, so unpausing onto one would collect nothing.
 */
export function subscriptionMerchantActions(
  subscription: Pick<PaymentSubscription, "status" | "nextCollectionDueAt">,
  plan: Pick<PaymentSubscriptionPlan, "status"> | null,
  now: number
): SubscriptionMerchantAction[] {
  const actions: SubscriptionMerchantAction[] = [];
  // Collect and unpause need an active plan; cancel needs only the subscription, so a plan that
  // could not be read never takes it away.
  const planActive = plan?.status === "active";
  const due =
    subscription.nextCollectionDueAt !== null &&
    parseStoredTimestamp(subscription.nextCollectionDueAt) <= now;
  if (planActive && isDirectSubscriptionCollectible(subscription.status) && due) {
    actions.push("collect");
  }
  if (planActive && subscription.status === "paused") actions.push("unpause");
  if (!isTerminalPaymentSubscriptionStatus(subscription.status)) actions.push("cancel");
  return actions;
}

/**
 * The newest attempt, by when it was due, then when it was written, compared as instants. An
 * attempt with an unreadable time never replaces one already picked.
 */
export function latestCollectionAttempt(
  attempts: readonly PaymentSubscriptionCollectionAttempt[]
): PaymentSubscriptionCollectionAttempt | null {
  let latest: {
    attempt: PaymentSubscriptionCollectionAttempt;
    due: number;
    created: number;
  } | null = null;
  for (const attempt of attempts) {
    const due = parseStoredTimestamp(attempt.dueAt);
    const created = parseStoredTimestamp(attempt.createdAt);
    if (latest === null || due > latest.due || (due === latest.due && created > latest.created)) {
      latest = { attempt, due, created };
    }
  }
  return latest?.attempt ?? null;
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

const subscriptionPlanDestinationViewSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("wallet"), label: z.string(), address: z.string().nullable() }),
  z.object({
    kind: z.literal("counterparty_account"),
    label: z.string(),
    address: z.string().nullable(),
  }),
  z.object({ kind: z.literal("none") }),
]);

export type SubscriptionPlanDestinationView = z.infer<typeof subscriptionPlanDestinationViewSchema>;

/** A contact account as the page names it: the contact, then the account's label when it has one. */
export function subscriptionCounterpartyAccountLabel(
  account: Pick<SubscriptionCounterpartyAccountView, "name" | "label">
): string {
  return account.label ? `${account.name} · ${account.label}` : account.name;
}

/** An address-book entry the page could not read, named by the address the plan stored. */
function storedDestinationLabel(entryId: string, destinationAddress: string | null): string {
  return destinationAddress === null ? entryId : shortenAddress(destinationAddress);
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
    if (destinationAddress === null) return { kind: "none" };
    return {
      kind: "wallet",
      label: shortenAddress(destinationAddress),
      address: destinationAddress,
    };
  }
  switch (destination.type) {
    case "wallet": {
      const wallet = wallets.find((entry) => entry.walletId === destination.walletId);
      if (wallet === undefined) {
        return {
          kind: "wallet",
          label: storedDestinationLabel(destination.walletId, destinationAddress),
          address: destinationAddress,
        };
      }
      return {
        kind: "wallet",
        label: wallet.label ?? shortenAddress(wallet.publicKey),
        address: wallet.publicKey,
      };
    }
    case "counterparty_account": {
      const account = accounts.find(
        (entry) => entry.counterpartyAccountId === destination.counterpartyAccountId
      );
      if (account === undefined) {
        return {
          kind: "counterparty_account",
          label: storedDestinationLabel(destination.counterpartyAccountId, destinationAddress),
          address: destinationAddress,
        };
      }
      return {
        kind: "counterparty_account",
        label: subscriptionCounterpartyAccountLabel(account),
        address: account.address,
      };
    }
    default: {
      const exhaustive: never = destination;
      throw new Error(`Unhandled plan destination: ${JSON.stringify(exhaustive)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Create a draft plan
// ---------------------------------------------------------------------------

export const SUBSCRIPTION_PLAN_DESTINATION_KINDS = ["wallet", "counterparty_account"] as const;
export type SubscriptionPlanDestinationKind = (typeof SUBSCRIPTION_PLAN_DESTINATION_KINDS)[number];

const subscriptionPlanDestinationBodySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("wallet"), walletId: z.string() }),
  z.object({
    type: z.literal("counterparty_account"),
    counterpartyId: z.string(),
    counterpartyAccountId: z.string(),
  }),
]);

const createSubscriptionPlanBodySchema = z.object({
  ownerWalletId: z.string(),
  token: z.string(),
  amount: z.string(),
  periodHours: z.number(),
  destination: subscriptionPlanDestinationBodySchema,
  pullerWalletId: z.string(),
});

export type CreateSubscriptionPlanBody = z.infer<typeof createSubscriptionPlanBodySchema>;

/** What the create form can be missing, named as its message is; each field reports its own. */
export const SUBSCRIPTION_PLAN_DRAFT_ERRORS = [
  "ownerWallet",
  "pullerWallet",
  "token",
  "amount",
  "periodHours",
  "destination",
] as const;
export type SubscriptionPlanDraftError = (typeof SUBSCRIPTION_PLAN_DRAFT_ERRORS)[number];

const AMOUNT_PATTERN = /^(?:0|[1-9]\d*)(?:\.\d{1,9})?$/;
const MAX_PERIOD_HOURS = 24 * 365;

function draftError(error: SubscriptionPlanDraftError) {
  return { message: error };
}

/**
 * The create form's fields and the create body they describe. The collecting wallet is required
 * and must not be the owner: the owner stays approved by people, while the collecting wallet signs
 * each period on a standing custody rule. A contact account must be one the page read, which
 * names its counterparty.
 */
export function subscriptionPlanDraftSchema(
  accounts: readonly SubscriptionCounterpartyAccountView[]
) {
  return z
    .object({
      ownerWalletId: z.string().min(1, draftError("ownerWallet")),
      pullerWalletId: z.string().min(1, draftError("pullerWallet")),
      token: z.string().min(1, draftError("token")),
      amount: z
        .string()
        .trim()
        .regex(AMOUNT_PATTERN, draftError("amount"))
        .regex(/[1-9]/, draftError("amount")),
      periodHours: z
        .string()
        .trim()
        .regex(/^\d+$/, draftError("periodHours"))
        .pipe(
          z.coerce
            .number<string>()
            .int(draftError("periodHours"))
            .min(1, draftError("periodHours"))
            .max(MAX_PERIOD_HOURS, draftError("periodHours"))
        ),
      destinationKind: z.enum(SUBSCRIPTION_PLAN_DESTINATION_KINDS),
      destinationWalletId: z.string(),
      /** The account picked, which names its counterparty. */
      destinationCounterpartyAccountId: z.string(),
    })
    .transform((fields, ctx): CreateSubscriptionPlanBody => {
      if (fields.pullerWalletId === fields.ownerWalletId) {
        ctx.addIssue({ code: "custom", path: ["pullerWalletId"], ...draftError("pullerWallet") });
        return z.NEVER;
      }
      const destination = planDraftDestination(fields, accounts);
      if (destination === null) {
        ctx.addIssue({
          code: "custom",
          path: [
            fields.destinationKind === "wallet"
              ? "destinationWalletId"
              : "destinationCounterpartyAccountId",
          ],
          ...draftError("destination"),
        });
        return z.NEVER;
      }
      return {
        ownerWalletId: fields.ownerWalletId,
        token: fields.token,
        amount: canonicalDecimalAmount(fields.amount),
        periodHours: fields.periodHours,
        destination,
        pullerWalletId: fields.pullerWalletId,
      };
    });
}

export type SubscriptionPlanDraftFields = z.input<ReturnType<typeof subscriptionPlanDraftSchema>>;

function planDraftDestination(
  fields: Pick<
    SubscriptionPlanDraftFields,
    "destinationKind" | "destinationWalletId" | "destinationCounterpartyAccountId"
  >,
  accounts: readonly SubscriptionCounterpartyAccountView[]
): CreateSubscriptionPlanBody["destination"] | null {
  switch (fields.destinationKind) {
    case "wallet":
      return fields.destinationWalletId
        ? { type: "wallet", walletId: fields.destinationWalletId }
        : null;
    case "counterparty_account": {
      const account = accounts.find(
        (entry) => entry.counterpartyAccountId === fields.destinationCounterpartyAccountId
      );
      if (account === undefined) return null;
      return {
        type: "counterparty_account",
        counterpartyId: account.counterpartyId,
        counterpartyAccountId: account.counterpartyAccountId,
      };
    }
    default: {
      const exhaustive: never = fields.destinationKind;
      throw new Error(`Unhandled destination kind: ${exhaustive}`);
    }
  }
}

/** A draft-error message from the schema's issues, read back as the error it names. */
export function parseSubscriptionPlanDraftError(
  message: string | undefined
): SubscriptionPlanDraftError {
  return z.enum(SUBSCRIPTION_PLAN_DRAFT_ERRORS).parse(message);
}

const subscriptionPlanDraftResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), body: createSubscriptionPlanBodySchema }),
  z.object({ ok: z.literal(false), error: z.enum(SUBSCRIPTION_PLAN_DRAFT_ERRORS) }),
]);

export type SubscriptionPlanDraftResult = z.infer<typeof subscriptionPlanDraftResultSchema>;

/** The create body for the draft the form describes, or the first field it is missing. */
export function buildCreateSubscriptionPlanBody(
  fields: SubscriptionPlanDraftFields,
  accounts: readonly SubscriptionCounterpartyAccountView[]
): SubscriptionPlanDraftResult {
  const result = subscriptionPlanDraftSchema(accounts).safeParse(fields);
  if (result.success) return { ok: true, body: result.data };
  return { ok: false, error: parseSubscriptionPlanDraftError(result.error.issues[0]?.message) };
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
  t: Translate,
  page: number
) {
  return readServer(
    request,
    `/v1/payments/subscriptions/${encodeURIComponent(
      subscriptionId
    )}/collection-attempts?page=${page}&pageSize=${COLLECTION_ATTEMPTS_PAGE_SIZE}`,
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

/** What the dashboard sends: a plan to create, an archive, or an action with nothing to add. */
type SubscriptionsRequestBody =
  | CreateSubscriptionPlanBody
  | { status: "archived" }
  | Record<string, never>;

function post(
  path: string,
  method: "POST" | "PATCH",
  body: SubscriptionsRequestBody
): Promise<Response> {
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

import type { PaginatedResponse } from "@sdp/types/pagination";
import {
  type ListPaymentRequestsResponse,
  PAYMENT_REQUEST_STATUSES,
  type PaymentRequest,
  type PaymentRequestLink,
} from "@sdp/types/payments";
import {
  type SolanaCluster,
  WELL_KNOWN_TOKENS,
  type WellKnownToken,
} from "@sdp/types/well-known-tokens";
import { z } from "zod";
import { dashboardFetch, dashboardRequest } from "@/lib/dashboard-fetch";
import { PAYMENT_REQUESTS_HREF } from "@/lib/payments-routes";
import type { SdpApiClient } from "@/lib/sdp-api";

export const PAYMENT_REQUESTS_PAGE_SIZE = 100;

/** The detail read's envelope, parsed at the API boundary. */
const paymentRequestDetailResponseSchema = z.object({
  data: z.object({
    id: z.string(),
    organizationId: z.string(),
    projectId: z.string().nullable(),
    walletId: z.string(),
    destinationAddress: z.string(),
    token: z.string(),
    amount: z.string(),
    reference: z.string(),
    status: z.enum(PAYMENT_REQUEST_STATUSES),
    expiresAt: z.string().nullable(),
    fulfilledByTransferId: z.string().nullable(),
    paidLate: z.boolean(),
    canceledByApiKeyId: z.string().nullable(),
    canceledByUserId: z.string().nullable(),
    canceledAt: z.string().nullable(),
    lifecycle: z.array(z.object({ status: z.enum(PAYMENT_REQUEST_STATUSES), at: z.string() })),
    createdBy: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }) satisfies z.ZodType<PaymentRequest>,
});

/** The link read's envelope, parsed: its token is a bearer credential (APE-849). */
const paymentRequestLinkResponseSchema = z.object({
  data: z.object({
    id: z.string(),
    publicToken: z.string().min(1),
  }) satisfies z.ZodType<PaymentRequestLink>,
});

export interface PaymentRequestTokenOption {
  mintAddress: string;
  symbol: string;
}

export type PaymentRequestsLocalErrorCode = "paymentRequestsLoadFailed";
export type PaymentRequestsResult = PaginatedResponse<PaymentRequest> & {
  localErrorCode?: PaymentRequestsLocalErrorCode;
};

/**
 * Well-known tokens deployed on the given cluster. Payment requests are
 * receives, so options are not gated by wallet balances — any requestable
 * token qualifies.
 *
 * @param cluster - Solana cluster the dashboard is currently pointed at.
 * @returns One `{ mintAddress, symbol }` option per well-known token that has
 *   a mint on the cluster (e.g. USDT is skipped on devnet). Never throws.
 */
export function deriveTokenOptions(cluster: SolanaCluster): PaymentRequestTokenOption[] {
  return Object.values(WELL_KNOWN_TOKENS).flatMap((token: WellKnownToken) => {
    const mint = token.mints[cluster];
    return mint ? [{ mintAddress: mint.address, symbol: token.symbol }] : [];
  });
}

/**
 * Fetches one page of payment requests for the authenticated project, newest first, up to
 * {@link PAYMENT_REQUESTS_PAGE_SIZE} rows.
 *
 * @param request - Authenticated SDP API fetcher.
 * @param options - The page (1-based), its size and an optional status.
 * @returns `{ ok: true, data, total }` on success; on any failure (non-2xx or
 *   network error) `{ ok: false, data: [], total: 0, error }` — never throws.
 */
export async function fetchPaymentRequests(
  request: SdpApiClient["request"],
  options: { page?: number; pageSize?: number; status?: PaymentRequest["status"] } = {}
): Promise<PaymentRequestsResult> {
  try {
    const query = new URLSearchParams({
      page: String(options.page ?? 1),
      pageSize: String(options.pageSize ?? PAYMENT_REQUESTS_PAGE_SIZE),
      ...(options.status ? { status: options.status } : {}),
    });
    const response = await request(`/v1/payments/requests?${query.toString()}`);
    if (!response.ok) {
      return { ok: false, data: [], total: 0, error: await response.text() };
    }
    const json = (await response.json()) as { data: ListPaymentRequestsResponse };
    return { ok: true, data: json.data.paymentRequests, total: json.data.total };
  } catch (error) {
    return {
      ok: false,
      data: [],
      total: 0,
      error: error instanceof Error ? error.message : undefined,
      localErrorCode: error instanceof Error ? undefined : "paymentRequestsLoadFailed",
    };
  }
}

/** Rows a page of the Requests list shows until the user picks another size. */
export const PAYMENT_REQUESTS_LIST_DEFAULT_PAGE_SIZE = 25;

/** Longest search the Requests list carries in its URL. */
const PAYMENT_REQUESTS_SEARCH_MAX_LENGTH = 200;

/** The Requests list's page, its size, its status filter and its search, as the URL carries them. */
export interface PaymentRequestsListState {
  page: number;
  pageSize: number;
  status: PaymentRequest["status"] | null;
  /** Trimmed, never empty; `null` when the list is not searched. */
  search: string | null;
}

function firstParamValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function parseListInteger(value: string | undefined, fallback: number): number {
  if (value === undefined || !/^\d+$/.test(value)) {
    return fallback;
  }
  const parsed = Number(value);
  return parsed > 0 ? parsed : fallback;
}

/**
 * The Requests list's state from its URL. Anything missing or malformed falls back to the
 * first page, the default size, every status and no search; the size never exceeds what the
 * API serves.
 *
 * @param params - The route's search params.
 * @returns The page, its size, the status filter and the search.
 */
export function parsePaymentRequestsListParams(
  params: Record<string, string | string[] | undefined>
): PaymentRequestsListState {
  const status = firstParamValue(params.status);
  const search = firstParamValue(params.search)
    ?.trim()
    .slice(0, PAYMENT_REQUESTS_SEARCH_MAX_LENGTH);
  return {
    page: parseListInteger(firstParamValue(params.page), 1),
    pageSize: Math.min(
      parseListInteger(firstParamValue(params.pageSize), PAYMENT_REQUESTS_LIST_DEFAULT_PAGE_SIZE),
      PAYMENT_REQUESTS_PAGE_SIZE
    ),
    status: PAYMENT_REQUEST_STATUSES.find((candidate) => candidate === status) ?? null,
    search: search ? search : null,
  };
}

/** Every well-known token's symbol by mint, on any cluster, for searching by symbol. */
const TOKEN_SYMBOL_BY_MINT: ReadonlyMap<string, string> = new Map(
  Object.values(WELL_KNOWN_TOKENS).flatMap((token: WellKnownToken) =>
    Object.values(token.mints).flatMap((mint) =>
      mint ? [[mint.address, token.symbol] as const] : []
    )
  )
);

/**
 * Whether a request matches a search: its amount, token, destination or reference contains the
 * needle, ignoring case.
 *
 * @param request - The request.
 * @param needle - The search, already trimmed.
 * @returns `true` when any of those fields contains the needle.
 */
export function paymentRequestMatchesSearch(
  request: Pick<PaymentRequest, "amount" | "token" | "destinationAddress" | "reference">,
  needle: string
): boolean {
  return [
    request.amount,
    TOKEN_SYMBOL_BY_MINT.get(request.token) ?? request.token,
    request.destinationAddress,
    request.reference,
  ]
    .join(" ")
    .toLowerCase()
    .includes(needle.toLowerCase());
}

/**
 * The Requests list's URL for a state, leaving out whatever is at its default.
 *
 * @param state - The page, its size, the status filter and the search.
 * @returns A path under {@link PAYMENT_REQUESTS_HREF}.
 */
export function paymentRequestsListHref(state: PaymentRequestsListState): string {
  const query = new URLSearchParams();
  if (state.page > 1) query.set("page", String(state.page));
  if (state.pageSize !== PAYMENT_REQUESTS_LIST_DEFAULT_PAGE_SIZE) {
    query.set("pageSize", String(state.pageSize));
  }
  if (state.status) query.set("status", state.status);
  if (state.search) query.set("search", state.search);
  const search = query.toString();
  return `${PAYMENT_REQUESTS_HREF}${search ? `?${search}` : ""}`;
}

const paymentRequestListRowSchema = z.object({
  id: z.string(),
  status: z.enum(PAYMENT_REQUEST_STATUSES),
  amount: z.string(),
  token: z.string(),
  destinationAddress: z.string(),
  reference: z.string(),
  createdAt: z.string(),
}) satisfies z.ZodType<
  Pick<
    PaymentRequest,
    "id" | "status" | "amount" | "token" | "destinationAddress" | "reference" | "createdAt"
  >
>;

/** A Requests list row: what the list shows and searches of a request. */
export type PaymentRequestListRow = z.infer<typeof paymentRequestListRowSchema>;

const paymentRequestsListResponseSchema = z.object({
  data: z.object({ paymentRequests: z.array(paymentRequestListRowSchema), total: z.number() }),
});

/** One page of the Requests list as its URL names it. */
export interface PaymentRequestsListPage {
  rows: PaymentRequestListRow[];
  /** How many requests the API counts for the status filter, across every page. */
  total: number;
  /**
   * Whether `total` is exactly how many requests the status filter matches. Under Awaiting
   * payment it is the API's count by stored status, an upper bound the list does not show.
   */
  totalIsExact: boolean;
  /** Whether the API has a page after this one. */
  hasNextPage: boolean;
}

/** Sends the list read: to the API from the server, through the dashboard's proxy from the browser. */
type PaymentRequestsListRequest = (query: URLSearchParams) => Promise<Response>;

/**
 * One page of the Requests list, read straight from the API's page: its page, its size and its
 * status filter. The search is not sent, since the API has none: the list matches it against
 * the page's rows (see PaymentRequestsWorkspace). Under Awaiting payment, the rows the API
 * returns as paid are left out (see below). A failed read rejects.
 */
async function readPaymentRequestsPage(
  send: PaymentRequestsListRequest,
  { page, pageSize, status }: Pick<PaymentRequestsListState, "page" | "pageSize" | "status">
): Promise<PaymentRequestsListPage> {
  const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
  if (status !== null) query.set("status", status);
  const response = await send(query);
  if (!response.ok) {
    throw new Error(`Payment requests read failed (${response.status}): ${await response.text()}`);
  }
  const { data } = paymentRequestsListResponseSchema.parse(await response.json());
  const hasNextPage = page * pageSize < data.total;
  if (status !== "awaiting_payment") {
    return { rows: data.paymentRequests, total: data.total, totalIsExact: true, hasNextPage };
  }
  // The API filters by the stored status, and listing then reconciles each open request on chain:
  // one paid since it was last read comes back paid (and is saved so). Awaiting payment leaves
  // those rows out, so no row shows the wrong status. Only this page is reconciled, so the API's
  // total still counts requests paid on other, unread pages: it is an upper bound, which the
  // list uses for its pages but does not show as a count (`totalIsExact: false`).
  // TODO(api): filter and count by the reconciled status, so Awaiting payment can show its count
  // again and Paid stops missing a request paid since its last read until something reads it
  // again. Known limitation of the API, not of this list.
  return {
    rows: data.paymentRequests.filter((row) => row.status === "awaiting_payment"),
    total: data.total,
    totalIsExact: false,
    hasNextPage,
  };
}

/**
 * The Requests list's read on the server, for the page to seed: it resolves to exactly what
 * {@link fetchPaymentRequestsListFromBrowser} does for the same page, and rejects when the
 * list cannot be read.
 */
export function readPaymentRequestsList(
  request: SdpApiClient["request"],
  state: Pick<PaymentRequestsListState, "page" | "pageSize" | "status">
): Promise<PaymentRequestsListPage> {
  return readPaymentRequestsPage(
    (query) => request(`/v1/payments/requests?${query.toString()}`),
    state
  );
}

/** The Requests list's read from the browser, through the dashboard's proxy. */
export function fetchPaymentRequestsListFromBrowser(
  state: Pick<PaymentRequestsListState, "page" | "pageSize" | "status">
): Promise<PaymentRequestsListPage> {
  return readPaymentRequestsPage(
    (query) =>
      dashboardRequest(`/api/dashboard/payments/requests?${query.toString()}`, {
        method: "GET",
        cache: "no-store",
      }),
    state
  );
}

export type PaymentRequestDetailResult =
  | { status: "found"; request: PaymentRequest }
  | { status: "not_found" }
  | { status: "error"; error: string | undefined };

/**
 * One payment request by id. Reads never carry the pay link's token (APE-849); see
 * {@link fetchPaymentRequestLinkToken}.
 *
 * @param request - Authenticated SDP API fetcher.
 * @param requestId - The request's id.
 * @returns The request, `not_found`, or the load error; never throws.
 */
export async function fetchPaymentRequestDetail(
  request: SdpApiClient["request"],
  requestId: string
): Promise<PaymentRequestDetailResult> {
  try {
    const response = await request(`/v1/payments/requests/${encodeURIComponent(requestId)}`);
    if (response.status === 404) return { status: "not_found" };
    if (!response.ok) return { status: "error", error: await response.text() };
    const json = paymentRequestDetailResponseSchema.parse(await response.json());
    return { status: "found", request: json.data };
  } catch (error) {
    return { status: "error", error: error instanceof Error ? error.message : undefined };
  }
}

/**
 * One payment request read from the browser, through the dashboard's proxy, for a page watching
 * an open request for its payment. Parsed like the server's read; a failed read throws, so the
 * watch keeps the last answer it had.
 *
 * @param requestId - The request's id.
 * @returns The request as the API holds it now.
 */
export async function fetchPaymentRequestFromBrowser(requestId: string): Promise<PaymentRequest> {
  const response = await dashboardRequest(
    `/api/dashboard/payments/requests/${encodeURIComponent(requestId)}`,
    { method: "GET", cache: "no-store" }
  );
  if (!response.ok) {
    throw new Error(await response.text());
  }
  return paymentRequestDetailResponseSchema.parse(await response.json()).data;
}

/**
 * The pay link's token, or null when the member's role does not hold
 * `payment_requests.manage` (a 403): the token is a bearer credential (APE-849).
 *
 * @param request - Authenticated SDP API fetcher.
 * @param requestId - The request's id.
 * @returns The token, null when refused, or the load error; never throws.
 */
export async function fetchPaymentRequestLinkToken(
  request: SdpApiClient["request"],
  requestId: string
): Promise<{ ok: true; publicToken: string | null } | { ok: false; error: string | undefined }> {
  try {
    const response = await request(
      `/v1/payments/requests/${encodeURIComponent(requestId)}/link-token`
    );
    if (response.status === 403) return { ok: true, publicToken: null };
    if (!response.ok) return { ok: false, error: await response.text() };
    const json = paymentRequestLinkResponseSchema.parse(await response.json());
    return { ok: true, publicToken: json.data.publicToken };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : undefined };
  }
}

/**
 * Cancel a payment request from the browser, through the dashboard's proxy, which sends it under
 * the action's Idempotency-Key. The page reads the request again afterwards, so the answer's
 * body is not kept.
 *
 * @param requestId - The request's id.
 * @returns Whether the API canceled it, with its error message when not; never throws.
 */
export async function cancelPaymentRequest(
  requestId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const result = await dashboardFetch(
    `/api/dashboard/payments/requests/${encodeURIComponent(requestId)}/cancel`,
    { method: "POST", body: {} }
  );
  return result.ok ? { ok: true } : { ok: false, error: result.error };
}

/** Who canceled a request, by the name the dashboard shows; `name` is null when it cannot be read. */
export type PaymentRequestCanceler =
  | { kind: "api_key"; id: string; name: string | null }
  | { kind: "member"; id: string; name: string | null };

const apiKeyNameResponseSchema = z.object({ data: z.object({ id: z.string(), name: z.string() }) });

const memberDirectoryPageSchema = z.object({
  data: z.object({
    members: z.array(
      z.object({
        user: z.object({ id: z.string(), email: z.string(), name: z.string().nullable() }),
      })
    ),
    meta: z.object({ hasMore: z.boolean() }),
  }),
});

/** The members directory's largest page, so an organization's members come in one read. */
const MEMBERS_LOOKUP_PAGE_SIZE = 100;
/** Pages read before the canceler is left unnamed: 1,000 members. */
const MEMBERS_LOOKUP_MAX_PAGES = 10;

function memberDisplayName(user: { email: string; name: string | null }): string | null {
  const name = user.name?.trim();
  if (name) return name;
  const email = user.email.trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

async function readApiKeyName(
  request: SdpApiClient["request"],
  apiKeyId: string
): Promise<string | null> {
  const response = await request(`/v1/api-keys/${encodeURIComponent(apiKeyId)}`);
  if (!response.ok) return null;
  return apiKeyNameResponseSchema.parse(await response.json()).data.name.trim() || null;
}

async function readMemberName(
  request: SdpApiClient["request"],
  userId: string
): Promise<string | null> {
  for (let page = 1; page <= MEMBERS_LOOKUP_MAX_PAGES; page += 1) {
    const query = new URLSearchParams({
      page: String(page),
      pageSize: String(MEMBERS_LOOKUP_PAGE_SIZE),
    });
    const response = await request(`/v1/members?${query.toString()}`);
    if (!response.ok) return null;
    const directory = memberDirectoryPageSchema.parse(await response.json()).data;
    const member = directory.members.find((candidate) => candidate.user.id === userId);
    if (member) return memberDisplayName(member.user);
    if (!directory.meta.hasMore) return null;
  }
  return null;
}

/**
 * Who canceled a request: the API key's name, read in the request's Project, or the member's
 * name (else email) from the organization's members. A key since deleted, a member since
 * removed, or a role that may not read either leaves the name null, and the page says "an API
 * key" or "a member" instead.
 *
 * @param request - Authenticated SDP API fetcher; the members read ignores its Project.
 * @param paymentRequest - The request as the API returned it.
 * @returns The canceler, or null when the request is not canceled or names nobody; never throws.
 */
export async function fetchPaymentRequestCanceler(
  request: SdpApiClient["request"],
  paymentRequest: PaymentRequest
): Promise<PaymentRequestCanceler | null> {
  if (paymentRequest.status !== "canceled") return null;
  const { canceledByApiKeyId: apiKeyId, canceledByUserId: userId } = paymentRequest;
  try {
    if (apiKeyId) {
      return {
        kind: "api_key",
        id: apiKeyId,
        name: await readApiKeyName(request, apiKeyId),
      };
    }
    if (userId) {
      return {
        kind: "member",
        id: userId,
        name: await readMemberName(request, userId),
      };
    }
  } catch {
    // A failed read only costs the name.
    if (apiKeyId) return { kind: "api_key", id: apiKeyId, name: null };
    if (userId) return { kind: "member", id: userId, name: null };
  }
  return null;
}

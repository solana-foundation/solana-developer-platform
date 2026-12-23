// NOTE: Server-only by construction: this module imports next/headers, which Next.js refuses to
// bundle into a Client Component module, so any client import of it fails the build. Server
// loaders that call it need no `import "server-only"`.
import { auth } from "@clerk/nextjs/server";
import { organizationTermsSchema, SDP_TERMS } from "@sdp/types/mainnet-access";
import type { ListProjectsResponse, Project } from "@sdp/types/projects";
import { ORGANIZATION_ROLES, type OrganizationRole } from "@sdp/types/roles";
import { hashWebTraceId } from "@sdp/types/trace-correlation";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { cache } from "react";
import { z } from "zod";
import type { OnboardingStatusResponse } from "@/app/(session)/dashboard/[projectId]/onboarding-status";
import { readApiErrorMessage } from "./api-error";
import { projectHref } from "./dashboard-project-path";
import { dashboardJson, dashboardResponseHeaders } from "./dashboard-response";
import { type ApiAnswer, apiErrorCode, IDEMPOTENCY_KEY_HEADER } from "./idempotency";
import { PROJECT_HEADER_NAME } from "./project-cookie";
import {
  createTimedTrace,
  logRouteResult,
  TRACE_ID_HEADER,
  TRACE_SOURCE_HEADER,
  type TraceContext,
} from "./request-tracing";
import { findSdpApiBaseUrl } from "./sdp-api-base-url";
import { getSdpAuth } from "./sdp-auth";

function getApiBaseUrl(): string {
  const base = findSdpApiBaseUrl({
    SDP_API_BASE_URL: process.env.SDP_API_BASE_URL,
    NEXT_PUBLIC_SDP_API_BASE_URL: process.env.NEXT_PUBLIC_SDP_API_BASE_URL,
    NEXT_PUBLIC_API_BASE_URL: process.env.NEXT_PUBLIC_API_BASE_URL,
  });
  if (!base) {
    throw new Error("SDP_API_BASE_URL is not configured");
  }
  return base;
}

type ClerkGetToken = () => Promise<string | null>;

/** A fresh trace id for a web-originated chain of sdp-api requests. */
function newWebTraceId(): string {
  return `web_${crypto.randomUUID().replaceAll("-", "")}`;
}

/**
 * Acquires the sdp-api bearer token: the Clerk session token, whose custom
 * claims (org_id, org_slug, email) come from the instance's
 * session-token customization. Takes `getToken` as a parameter because server
 * contexts get it from `auth()` while the proxy middleware gets it from its
 * `clerkMiddleware` callback.
 */
async function acquireClerkToken(getToken: ClerkGetToken): Promise<string> {
  const token = await getToken();
  if (!token) {
    throw new Error("Failed to acquire Clerk token");
  }

  return token;
}

const getRequestClerkToken = cache(async (): Promise<string> => {
  const { getToken, orgId } = await getSdpAuth();
  if (!orgId) {
    throw new Error("Active Clerk organization required");
  }
  return acquireClerkToken(getToken);
});

type SdpApiRequestFn = (path: string, options?: RequestInit) => Promise<Response>;

function roundDuration(durationMs: number): number {
  return Math.round(durationMs * 10) / 10;
}

function emitApiRequestLog(event: string, payload: Record<string, unknown>): void {
  try {
    console.info(JSON.stringify({ event, timestamp: new Date().toISOString(), ...payload }));
  } catch {
    // A failed telemetry sink must not change an API request outcome.
  }
}

function createTraceRequestId(traceId: string, sequence: number): string {
  const suffix = sequence.toString().padStart(2, "0");
  return `${traceId}:${suffix}`.slice(0, 128);
}

function createSdpApiRequest(
  token: string,
  projectId: string | null,
  traceContext?: TraceContext
): SdpApiRequestFn {
  let requestSequence = 0;

  return async (path: string, options: RequestInit = {}): Promise<Response> => {
    const url = `${getApiBaseUrl()}${path.startsWith("/") ? path : `/${path}`}`;
    requestSequence += 1;

    const traceId = traceContext?.traceId ?? newWebTraceId();
    const requestId = createTraceRequestId(traceId, requestSequence);
    const source = traceContext?.source ?? "sdp-web";
    const headers = new Headers(options.headers);
    if (!headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${token}`);
    }
    if (options.body !== undefined && options.body !== null) {
      headers.set("Content-Type", "application/json");
    }
    // The API replaces these IDs; its returned X-Request-ID joins this web log
    // to the API log, while these server-generated values also reach the gateway.
    headers.set(TRACE_ID_HEADER, traceId);
    headers.set(TRACE_SOURCE_HEADER, source);
    headers.set("X-Request-ID", requestId);
    if (projectId && !headers.has(PROJECT_HEADER_NAME)) {
      headers.set(PROJECT_HEADER_NAME, projectId);
    }
    const method = options.method ?? "GET";
    const send = async () => {
      const webTraceHash = await hashWebTraceId(traceId).catch(() => null);
      const fields = {
        traceId,
        source,
        requestId,
        method,
        web_trace_hash: webTraceHash ?? undefined,
      };
      emitApiRequestLog("sdp_web_api_attempt", fields);
      const startedAt = performance.now();
      try {
        const response = await fetch(url, {
          ...options,
          headers,
          cache: "no-store",
        });
        emitApiRequestLog("sdp_web_api_request", {
          ...fields,
          status: response.status,
          durationMs: roundDuration(performance.now() - startedAt),
          upstreamRequestId: response.headers.get("X-Request-ID"),
          upstreamServerTiming: response.headers.get("Server-Timing"),
        });
        return response;
      } catch (error) {
        emitApiRequestLog("sdp_web_api_request", {
          ...fields,
          outcome: "network_failed",
          durationMs: roundDuration(performance.now() - startedAt),
        });
        throw error;
      }
    };

    return send();
  };
}

export class SdpApiResponseError extends Error {
  constructor(
    readonly status: number,
    readonly responseBody: string,
    /** Whether sdp-api answered from a stored result (`Idempotent-Replayed`). */
    readonly replayed = false
  ) {
    super(`SDP API request failed (${status}): ${responseBody}`);
    this.name = "SdpApiResponseError";
  }
}

async function parseSdpApiResponse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = await res.text();
    throw new SdpApiResponseError(
      res.status,
      body,
      res.headers.get("Idempotent-Replayed") === "true"
    );
  }

  if (res.status === 204) {
    return {} as T;
  }

  const json = (await res.json()) as unknown;

  if (json && typeof json === "object" && "data" in json) {
    return (json as { data: T }).data;
  }

  return json as T;
}

/**
 * Pull a human-readable message out of the `SDP API request failed (N): {body}`
 * error thrown by {@link parseSdpApiResponse}: prefer the JSON `error.message`,
 * then the raw body, then the original error text.
 */
export function extractSdpApiErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return "Unknown error.";
  const match = /^SDP API request failed \(\d+\):\s*([\s\S]*)$/.exec(error.message);
  if (!match) return error.message;
  const body = match[1] ?? "";
  try {
    const payload: unknown = JSON.parse(body);
    return readApiErrorMessage(payload) ?? (body || error.message);
  } catch {
    return body || error.message;
  }
}

/**
 * The same unwrapping as {@link extractSdpApiErrorMessage}, but keeping the
 * status alongside the message.
 *
 * Callers that must tell a conclusive refusal from an outcome that may still
 * have committed need the code, not just the text: under 500 (and not 408 or
 * 429) the server answered and nothing was written; anything else leaves the
 * question open. A `null` status means no response was attributable at all,
 * which belongs on the open side of that line.
 */
export function extractSdpApiError(error: unknown): { status: number | null; message: string } {
  if (error instanceof SdpApiResponseError) {
    return { status: error.status, message: extractSdpApiErrorMessage(error) };
  }
  if (!(error instanceof Error)) {
    return { status: null, message: "Unknown error." };
  }
  // Errors that crossed a server-action boundary arrive as plain Errors with
  // the constructor's message text but no prototype, so the status has to come
  // back out of the string.
  const match = /^SDP API request failed \((\d+)\):/.exec(error.message);
  return {
    status: match ? Number.parseInt(match[1] ?? "", 10) : null,
    message: extractSdpApiErrorMessage(error),
  };
}

/**
 * What sdp-api answered a failed call, for a server action to hand back to the
 * browser that owns the Idempotency-Key: the browser never sees the status or
 * `Idempotent-Replayed` through a server action, and needs both to apply
 * `answerRetiresKey`.
 *
 * @param cause - What the sdp-api call threw, as a `catch` hands it over.
 */
export function sdpApiAnswer(cause: unknown): ApiAnswer {
  if (cause instanceof SdpApiResponseError) {
    return {
      status: cause.status,
      replayed: cause.replayed,
      code: apiErrorCode(cause.responseBody),
    };
  }
  // Crossed a server-action boundary: the body survives only in the message.
  const body =
    cause instanceof Error
      ? /^SDP API request failed \(\d+\): ([\s\S]*)$/.exec(cause.message)
      : null;
  return {
    status: extractSdpApiError(cause).status,
    replayed: false,
    code: body?.[1] === undefined ? null : apiErrorCode(body[1]),
  };
}

export interface SdpApiClient {
  request: SdpApiRequestFn;
  fetch: <T>(path: string, options?: RequestInit) => Promise<T>;
}

// Keyed by token so the layout's bootstrap list and the project resolution below
// share one request-cached read: both hand in the same request-bound token.
const fetchRequestProjects = cache(async (token: string): Promise<Project[]> => {
  const client = assembleSdpApiClient(
    createSdpApiRequest(token, null, {
      traceId: newWebTraceId(),
      source: "dashboard.projects.bootstrap",
    })
  );
  const response = await client.fetch<ListProjectsResponse>("/v1/projects");
  return response.projects;
});

const getRequestProjects = cache(
  async (): Promise<Project[]> => await fetchRequestProjects(await getRequestClerkToken())
);

export function listSdpProjects(): Promise<Project[]> {
  return getRequestProjects();
}

/**
 * The Projects of the organization a session token names, for a token the
 * browser minted for one of the user's other organizations (`getToken({ organizationId })`).
 * Everything else lists the request's own organization through `listSdpProjects`.
 *
 * @param token - A Clerk session token naming an organization.
 * @returns That organization's Projects; sdp-api refuses a token it does not admit.
 */
export function listSdpProjectsForToken(token: string): Promise<Project[]> {
  return fetchRequestProjects(token);
}

const currentMemberSchema = z.object({
  role: z.enum(ORGANIZATION_ROLES),
  organizationId: z.string(),
  // Older API revisions omit it; they record no acceptance.
  terms: organizationTermsSchema.optional(),
});

const getRequestMember = cache(async (): Promise<z.infer<typeof currentMemberSchema>> => {
  const client = assembleSdpApiClient(
    createSdpApiRequest(await getRequestClerkToken(), null, {
      traceId: newWebTraceId(),
      source: "dashboard.members.me",
    })
  );
  return currentMemberSchema.parse(await client.fetch<unknown>("/v1/members/me"));
});

/**
 * The signed-in person's Organization Role in the active organization, as SDP
 * holds it (ADR 0012), read once per request. Every page gate takes it from
 * here, never from the Clerk session's role claim.
 *
 * @returns The caller's Organization Role.
 */
export async function requestMemberRole(): Promise<OrganizationRole> {
  return (await getRequestMember()).role;
}

/**
 * The organization that has yet to accept the Terms of Use this build shows, read with
 * {@link requestMemberRole}'s call. Null once accepted, and while the API holds another version
 * current (mid-deploy): it would refuse an acceptance of this one.
 *
 * @returns The organization's SDP id, or null when nothing is owed.
 */
export async function requestOrganizationOwingTerms(): Promise<string | null> {
  const { organizationId, terms } = await getRequestMember();
  return terms?.acceptanceRequired && terms.version === SDP_TERMS.version ? organizationId : null;
}

const getRequestOnboardingStatus = cache(async (): Promise<OnboardingStatusResponse> => {
  const client = assembleSdpApiClient(
    createSdpApiRequest(await getRequestClerkToken(), null, {
      traceId: newWebTraceId(),
      source: "dashboard.onboarding.status",
    })
  );
  return client.fetch<OnboardingStatusResponse>("/v1/onboarding/status", {
    signal: AbortSignal.timeout(10_000),
  });
});

/**
 * The organization's onboarding status, read once per request. The layout's quick start and a
 * page's own gate (Earn's provider access) render in the same request, so they share this one
 * call. A failure rejects every caller alike, and each decides what unknown means for it.
 *
 * @returns The status as the API answers it.
 */
export function requestOnboardingStatus(): Promise<OnboardingStatusResponse> {
  return getRequestOnboardingStatus();
}

/**
 * An org-less SDP API client for a signed-in person with no active
 * organization: the only call it serves is creating their organization.
 *
 * @returns A client bearing the session token, with no organization or project.
 */
export async function createSignupSdpApiClient(): Promise<SdpApiClient> {
  const { getToken } = await getSdpAuth();
  return assembleSdpApiClient(createSdpApiRequest(await acquireClerkToken(getToken), null));
}

function assembleSdpApiClient(request: SdpApiRequestFn): SdpApiClient {
  return {
    request,
    fetch: async <T>(path: string, options: RequestInit = {}): Promise<T> => {
      const res = await request(path, options);
      return parseSdpApiResponse<T>(res);
    },
  };
}

const getRequestProjectId = cache(async (): Promise<string> => {
  const projectId = (await headers()).get(PROJECT_HEADER_NAME);
  if (projectId === null) {
    throw new Error(
      `${PROJECT_HEADER_NAME} missing: Project-scoped server code runs only for a /dashboard/<projectId> page or action, or a dashboardRequest call`
    );
  }
  return projectId;
});

/**
 * The Project the current request acts on: the one its tab renders. proxy.ts
 * sets `x-project-id` from the URL for page renders and server actions (Next
 * posts actions to the tab's URL); browser calls to `/api/*` send it through
 * `dashboardRequest`. There is no other source and no default (HOO-1965).
 *
 * @returns The request's Project id.
 */
export function requestProjectId(): Promise<string> {
  return getRequestProjectId();
}

/**
 * Server-side link to a dashboard page inside the request's Project, for
 * `redirect`, `revalidatePath` and server-rendered hrefs.
 *
 * @param dashboardPath - Project-less dashboard path, e.g. `/dashboard/payments`.
 * @returns The same path under the request's Project.
 */
export async function requestProjectHref(dashboardPath: string): Promise<string> {
  return projectHref(await requestProjectId(), dashboardPath);
}

/**
 * Org- and project-scoped clients for one request, built from one request-bound Clerk
 * token so the same token is not acquired twice, and without a project header on the
 * organization client.
 *
 * @param traces.organizationTraceContext - Trace for the organization client's requests.
 * @param traces.projectTraceContext - Trace for the project client's requests.
 * @returns The organization client and the client scoped to the request's Project.
 */
export async function createRequestScopedSdpApiClients(traces: {
  organizationTraceContext?: TraceContext;
  projectTraceContext?: TraceContext;
}): Promise<{
  organizationClient: SdpApiClient;
  projectClient: SdpApiClient;
}> {
  const [token, projectId] = await Promise.all([getRequestClerkToken(), requestProjectId()]);
  return {
    organizationClient: assembleSdpApiClient(
      createSdpApiRequest(token, null, traces.organizationTraceContext)
    ),
    projectClient: assembleSdpApiClient(
      createSdpApiRequest(token, projectId, traces.projectTraceContext)
    ),
  };
}

/**
 * Creates an org-scoped client from an explicit bearer token, for the proxy
 * middleware where Clerk's request-bound `auth()` helper is unavailable.
 */
export function createTokenSdpApiClient(token: string): SdpApiClient {
  return assembleSdpApiClient(createSdpApiRequest(token, null));
}

/**
 * Creates the SDP API client for the request's Project (see `requestProjectId`).
 * The id is relayed upstream unchecked: sdp-api's project context is the only
 * authority on whether this caller may act on it. Org-scoped endpoints go
 * through `createOrgSdpApiClient` instead.
 *
 * @param traceContext - Trace to attach the upstream requests to.
 * @returns A client whose every request carries the request's Project.
 */
export async function createSdpApiClient(traceContext?: TraceContext): Promise<SdpApiClient> {
  const [token, projectId] = await Promise.all([getRequestClerkToken(), requestProjectId()]);
  return assembleSdpApiClient(createSdpApiRequest(token, projectId, traceContext));
}

/**
 * Creates an org-scoped SDP API client (no project header) for the endpoints
 * that exist outside any project: projects, members, allowlist, organizations.
 */
export async function createOrgSdpApiClient(traceContext?: TraceContext): Promise<SdpApiClient> {
  return assembleSdpApiClient(
    createSdpApiRequest(await getRequestClerkToken(), null, traceContext)
  );
}

export function proxyFailure(
  trace: ReturnType<typeof createTimedTrace>,
  status: number,
  message: string
): NextResponse {
  logRouteResult(trace, status, { error: message });
  return dashboardJson({ error: { message } }, { status, trace });
}

/**
 * The upstream headers plus the caller's Idempotency-Key on a mutation
 * (HOO-1918). The key is the one piece of client-owned transport metadata every
 * mutation forwards: without it, a retried request is a new one upstream.
 */
function withForwardedIdempotencyKey(
  request: Request,
  upstreamHeaders: HeadersInit | undefined
): HeadersInit | undefined {
  const idempotencyKey = request.headers.get(IDEMPOTENCY_KEY_HEADER);
  if (idempotencyKey === null || request.method === "GET" || request.method === "HEAD") {
    return upstreamHeaders;
  }
  const headers = new Headers(upstreamHeaders);
  if (!headers.has(IDEMPOTENCY_KEY_HEADER)) {
    headers.set(IDEMPOTENCY_KEY_HEADER, idempotencyKey);
  }
  return headers;
}

/** The headers sdp-api answers a keyed request with, passed back to the browser. */
const IDEMPOTENCY_RESPONSE_HEADERS = ["Idempotent-Replayed", "Retry-After"] as const;

type IdempotencyResponseHeader = (typeof IDEMPOTENCY_RESPONSE_HEADERS)[number];

/** What sdp-api says about a keyed request, passed back to the browser. */
function idempotencyResponseHeaders(
  response: Response
): Partial<Record<IdempotencyResponseHeader, string>> {
  const headers: Partial<Record<IdempotencyResponseHeader, string>> = {};
  for (const name of IDEMPOTENCY_RESPONSE_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return headers;
}

/**
 * Proxies a dashboard API route to sdp-api: forwards the incoming method and
 * body to `path` and streams the upstream response back with trace headers.
 * The project is the one the calling tab sent as `x-project-id`, never the
 * shared selection cookie, so a tab rendering project A keeps acting on A after
 * another tab switches to B. Unauthenticated callers get 401/403, a request
 * without the header 400, other local failures 500, with the standard
 * `{ error: { message } }` envelope. An `organizationScoped` route names no
 * project: it serves pages outside any project, such as the mainnet request
 * page of an organization that lists none.
 */
export async function proxyToSdpApi({
  request,
  traceSource,
  path,
  upstreamHeaders,
  organizationScoped = false,
}: {
  request: Request;
  traceSource: string;
  path: string;
  /** The upstream route sits outside any project, so no `x-project-id` is required or sent. */
  organizationScoped?: boolean;
  /**
   * Headers deliberately selected by the route handler for the upstream API.
   * The proxy never copies the incoming header bag: auth, project and tracing
   * remain server-owned, while endpoint-specific metadata is opt-in.
   */
  upstreamHeaders?: HeadersInit;
}): Promise<NextResponse> {
  const trace = createTimedTrace(traceSource, request);

  const { userId, orgId } = await auth();
  if (!userId) {
    return proxyFailure(trace, 401, "Authentication required");
  }
  if (!orgId) {
    return proxyFailure(trace, 403, "Active organization required");
  }
  if (!organizationScoped && request.headers.get(PROJECT_HEADER_NAME) === null) {
    return proxyFailure(trace, 400, `${PROJECT_HEADER_NAME} header required`);
  }

  try {
    const traceContext = trace.childContext(`${traceSource}.api`);
    const apiClient = organizationScoped
      ? await createOrgSdpApiClient(traceContext)
      : await createSdpApiClient(traceContext);
    const method = request.method;
    const rawBody = method === "GET" || method === "HEAD" ? "" : await request.text();
    const response = await apiClient.request(path, {
      method,
      body: rawBody === "" ? undefined : rawBody,
      headers: withForwardedIdempotencyKey(request, upstreamHeaders),
    });

    logRouteResult(trace, response.status);

    return new NextResponse(response.body, {
      status: response.status,
      headers: dashboardResponseHeaders(trace, {
        "Content-Type": response.headers.get("Content-Type") ?? "application/json",
        ...idempotencyResponseHeaders(response),
      }),
    });
  } catch (error) {
    return proxyFailure(
      trace,
      500,
      error instanceof Error ? error.message : "SDP API proxy request failed"
    );
  }
}

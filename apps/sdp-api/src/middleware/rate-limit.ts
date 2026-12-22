import type { Context, Next } from "hono";
import { routePath } from "hono/route";
import { presentsApiKey } from "@/lib/api-key-format";
import { BoundedLruMap } from "@/lib/bounded-lru";
import { verifyClerkJwtForRequest } from "@/lib/clerk-token";
import { getClientIp } from "@/lib/client-ip";
import { rateLimited, serviceUnavailable } from "@/lib/errors";
import { getLogger } from "@/runtime/logger";
import type { Env } from "@/types/env";
import { matchesFreePath } from "./path-match";

/** Length of every rate limit window; counter buckets align to it. */
export const RATE_LIMIT_WINDOW_MS = 60_000;

/** Maximum admitted requests per window, per API key. */
export const API_KEY_MAX_REQUESTS = 100;

/** Maximum admitted requests per window, per client IP, for a request without a credential. */
export const ANONYMOUS_MAX_REQUESTS = 20;

/**
 * Per-user-per-org ceiling for dashboard traffic (Clerk JWT). Dashboard
 * pages fan out many BFF calls in parallel, so this sits
 * well above interactive use while still bounding a scripted session; costly
 * endpoints layer tighter metered quotas on top (see metered-quota.ts).
 */
export const DASHBOARD_ACTOR_MAX_REQUESTS = 300;

/**
 * Per-IP ceiling for requests that present an API key on a path where API-key
 * authentication runs (AUTHENTICATED_PATHS). Keyed traffic gets its
 * real limit per key id after auth (enforceRateLimit in the auth middleware),
 * so the anonymous limit must not apply — it would cap every key at 20/min
 * per IP. The key is unverified at this point, so a high IP ceiling still
 * bounds invalid-key spray (a fresh hash per request) against the DB read in
 * auth. Anywhere else a presented key is never checked, so it buys nothing.
 * Valid keys behind one address share this ceiling, so it is set apart from
 * the per-key limit and far above it: many keys on one NAT address each keep
 * their own full quota.
 */
export const KEYED_IP_BACKSTOP_MAX_REQUESTS = 50_000;

/**
 * The mounts whose routers authenticate the caller, matched as segment
 * prefixes by matchesFreePath: API keys and Clerk sessions through
 * `unifiedAuthMiddleware` and the gates built on it, and Clerk sessions alone
 * through the onboarding and organization-signup middlewares under `/v1`.
 * Only here does a credential choose a tier: a verified Clerk session its
 * per-user limit, an API key the keyed IP backstop with the auth middleware's
 * per-key limit behind it. On every other path (`/pay` above all, which makes
 * the fee payer sign for anyone) no credential is ever checked, so none is
 * read: the anonymous limit applies whatever headers are sent (a payment
 * link's status read counts in its own bucket at that limit), and no JWKS
 * verification runs.
 */
export const AUTHENTICATED_PATHS = ["/v1", "/internal/dashboard", "/admin/onboarding-allowlist"];

/**
 * A payment link's status read, `GET /pay/:token`, as matchesFreePath matches it: one segment,
 * so `/pay/:token/tx` is not one. The pay page reads it again while its payer waits.
 */
const PAY_LINK_STATUS_PATH = "/pay/*";

/**
 * The status reads' counter: one client address, apart from its anonymous bucket, so pages
 * polling behind one address never spend the limit the wallet's `/pay/:token/tx` requests need.
 *
 * @param clientIp - The proxy-verified client address, or `unknown`.
 * @returns The counter's identifier.
 */
export function payLinkStatusIdentifier(clientIp: string): string {
  return `pay-link-status:${clientIp}`;
}

/**
 * Per-key-hash flood guard the auth middleware applies before it reads the
 * key's row. It bounds the DB reads one credential, valid or not, can cost;
 * the key's own limit is then enforced per key id.
 */
export const API_KEY_PRE_READ_MAX_REQUESTS = API_KEY_MAX_REQUESTS;

/**
 * The flood guard's counter: one key hash from one client address. An
 * address the proxy did not verify shares the `unknown` bucket, as the per-IP
 * backstop does.
 */
export function apiKeyFloodGuardIdentifier(keyHash: string, clientIp: string | null): string {
  return `api-key:${keyHash}:ip:${clientIp ?? "unknown"}`;
}

/**
 * Per-user ceiling for verified Clerk dashboard traffic. Set well above what a person
 * driving the UI produces — a dashboard page can fan out to a dozen endpoints and
 * several panels poll on timers — so this is a runaway-loop backstop, not a throttle
 * anyone should meet while using the product.
 */
export const CLERK_USER_MAX_REQUESTS = 600;

/**
 * Builds the KV key for one identifier's counter in one window bucket.
 *
 * @param identifier - Counter scope (client IP or API key id).
 * @param windowStart - Bucket start in epoch ms, as produced by getWindowStart.
 * @returns The `ratelimit:<identifier>:<windowStart>` KV key.
 */
function getWindowKey(identifier: string, windowStart: number): string {
  return `ratelimit:${identifier}:${windowStart}`;
}

/**
 * Extracts the token from a `Bearer <token>` Authorization header.
 *
 * @param c - Request context.
 * @returns The token without the Bearer prefix, or null when the header is
 *   absent or uses another scheme.
 */
function extractBearerToken(c: Context<{ Bindings: Env }>): string | null {
  const authHeader = c.req.header("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return null;
  }

  return authHeader.slice(7);
}

/**
 * Checks whether a token has the three-segment shape of a JWT. Shape only —
 * no verification.
 *
 * @param token - Bearer token to inspect.
 * @returns True when the token has exactly three dot-separated segments.
 */
function looksLikeJwt(token: string): boolean {
  return token.split(".").length === 3;
}

/**
 * Strips trailing slashes so issuer URLs compare equal regardless of how the
 * environment or token happens to spell them.
 *
 * @param value - Issuer URL.
 * @returns The URL without trailing slashes.
 */
function normalizeIssuer(value: string): string {
  return value.replace(/\/+$/, "");
}

/**
 * Decodes a JWT's payload segment (base64url) without verifying the
 * signature — only safe for cheap pre-checks like issuer matching.
 *
 * @param token - JWT to decode.
 * @returns The payload object, or null when the token is malformed or the
 *   payload is not a JSON object.
 */
function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return null;
  }

  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
    const json = atob(padded);
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Cheap unverified check that a JWT claims our Clerk issuer, used to decide
 * whether the expensive signature verification is worth attempting.
 *
 * @param token - JWT-shaped bearer token.
 * @param env - Environment providing CLERK_ISSUER.
 * @returns True when the token's iss claim matches CLERK_ISSUER; false when
 *   the claim is absent, different, or CLERK_ISSUER is unset.
 */
function looksLikeClerkJwt(token: string, env: Env): boolean {
  const expectedIssuer = env.CLERK_ISSUER?.trim();
  if (!expectedIssuer) {
    return false;
  }

  const payload = decodeJwtPayload(token);
  const tokenIssuer = typeof payload?.iss === "string" ? payload.iss : null;
  if (!tokenIssuer) {
    return false;
  }

  return normalizeIssuer(tokenIssuer) === normalizeIssuer(expectedIssuer);
}

/**
 * The verified Clerk user id, or null when the token isn't a valid Clerk JWT.
 *
 * Dashboard traffic used to skip rate limiting entirely, which left every authenticated
 * endpoint unbounded per user: a signed-in caller could loop any write endpoint (each
 * several queries plus a write). Verification is already cached per request by
 * `verifyClerkJwtForRequest`, so keying on the user costs nothing extra.
 *
 * @param c - Request context (provides the JWKS configuration).
 * @param token - JWT-shaped bearer token.
 * @returns The token's `sub` claim, or null when verification fails.
 */
async function verifiedClerkUserId(
  c: Context<{ Bindings: Env }>,
  token: string
): Promise<string | null> {
  try {
    const payload = await verifyClerkJwtForRequest(c, token);
    return payload.sub ?? null;
  } catch {
    return null;
  }
}

/**
 * A fixed-window limiter held in this instance's memory, used only while the
 * shared counter store is unavailable, so a Redis outage leaves a bound in
 * place instead of none. It counts per identifier, per instance, with the
 * same ceiling the store would apply; the map is LRU-bounded, so a spray of
 * identifiers cannot grow it, at the cost of forgetting the coldest counts.
 */
export class InProcessRateLimiter {
  private readonly windows: BoundedLruMap<string, { windowStart: number; count: number }>;

  constructor(
    private readonly name: string,
    maxTrackedIdentifiers: number
  ) {
    this.windows = new BoundedLruMap(maxTrackedIdentifiers);
  }

  /**
   * @throws AppError RATE_LIMITED (429) with a Retry-After header once the
   *   identifier has used `maxRequests` in the current window on this instance.
   */
  enforce(
    c: Context<{ Bindings: Env }>,
    identifier: string,
    maxRequests: number,
    windowMs: number
  ): void {
    const { windowStart, count } = this.assertNotExhausted(c, identifier, maxRequests, windowMs);
    this.windows.set(identifier, { windowStart, count: count + 1 });
  }

  /**
   * Refuses, as `enforce` would, an identifier that has used `maxRequests` in
   * the current window, without counting this call: for a limit that counts
   * only failures, checked before the work that might fail.
   *
   * @throws AppError RATE_LIMITED (429) with a Retry-After header.
   */
  assertNotExhausted(
    c: Context<{ Bindings: Env }>,
    identifier: string,
    maxRequests: number,
    windowMs: number
  ): { windowStart: number; count: number } {
    const now = Date.now();
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const current = this.windows.get(identifier);
    const count = current?.windowStart === windowStart ? current.count : 0;
    if (count >= maxRequests) {
      const retryAfter = Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
      c.header("Retry-After", retryAfter.toString());
      getLogger().warn(
        {
          event: "sdp_api_rate_limit_rejected",
          tier: `${this.name}_in_process_fallback`,
          method: c.req.method,
          route: routePath(c, -1) || "unmatched",
          limit: maxRequests,
        },
        "In-process fallback rate limit rejected request"
      );
      throw rateLimited(`Rate limit exceeded. Retry after ${retryAfter} seconds.`);
    }
    return { windowStart, count };
  }

  /** Forget every count, so a test starts from an empty instance. */
  resetForTesting(): void {
    this.windows.clear();
  }
}

/** Distinct client IPs each per-IP fallback remembers. */
const PER_IP_FALLBACK_MAX_TRACKED = 10_000;

/**
 * The keyed per-IP backstop's in-process stand-in while the shared counter
 * store is down. The auth flood guard counts per key hash, so without this a
 * client sending a fresh key each request would reach the auth read unbounded
 * during an outage.
 */
export const keyedIpBackstopFallback = new InProcessRateLimiter(
  "keyed_ip_backstop",
  PER_IP_FALLBACK_MAX_TRACKED
);

/**
 * The anonymous per-IP limit's in-process stand-in while the shared counter
 * store is down, so no unauthenticated path runs unmetered during an outage.
 * It counts per instance rather than refusing: `/pay` reads stay up, and the
 * sponsored signature `/pay` produces is still refused by sponsorship budget
 * admission, which fails closed on the same store.
 */
export const anonymousFallback = new InProcessRateLimiter(
  "anonymous_default",
  PER_IP_FALLBACK_MAX_TRACKED
);

/** The status reads' in-process stand-in, as anonymousFallback is the anonymous limit's. */
export const payLinkStatusFallback = new InProcessRateLimiter(
  "pay_link_status",
  PER_IP_FALLBACK_MAX_TRACKED
);

/**
 * Keep all three headers on the quota with the fewest requests left. A refusal
 * always wins, even if an earlier check admitted its last request.
 */
export function reportRateLimit(
  c: Context<{ Bindings: Env }>,
  quota: { admitted: boolean; limit: number; remaining: number; resetAtMs: number }
): void {
  const previous = c.get("reportedRateLimit");
  const { admitted, limit, remaining, resetAtMs } = quota;
  if (
    admitted &&
    previous &&
    (previous.remaining < remaining ||
      (previous.remaining === remaining && previous.limit <= limit))
  ) {
    return;
  }

  c.set("reportedRateLimit", { limit, remaining });
  c.header("X-RateLimit-Limit", String(limit));
  c.header("X-RateLimit-Remaining", String(remaining));
  c.header("X-RateLimit-Reset", String(Math.ceil(resetAtMs / 1000)));
}

/**
 * The earliest instant a refused identifier could be admitted, assuming no
 * other admission meanwhile (another one only pushes it later). The estimate
 * is `current + previous * weight`, and only the weight moves: it falls
 * linearly to zero across this window. When even a zero weight leaves the
 * current window full, nothing admits before it ends.
 */
export function nextAdmissionAt(input: {
  maxRequests: number;
  windowStart: number;
  windowMs: number;
  admission: { current: number; previous: number };
}): number {
  const { maxRequests, windowStart, windowMs, admission } = input;
  const windowEnd = windowStart + windowMs;
  // The store admits while current + previous * weight < max, so the
  // previous window's weighted share must fall below this room.
  const room = maxRequests - admission.current;
  if (room <= 0 || admission.previous <= 0) {
    return windowEnd;
  }
  const elapsed = windowMs * (1 - room / admission.previous);
  return Math.min(windowEnd, windowStart + Math.max(0, Math.floor(elapsed) + 1));
}

/**
 * Enforces an approximate sliding-window rate limit for the identifier.
 *
 * Time is bucketed into fixed RATE_LIMIT_WINDOW_MS windows. The trailing
 * window ending "now" covers all of the current bucket plus a slice of the
 * previous one, so the request count is estimated as
 * `current + previous * (1 - elapsed/windowMs)` — the previous bucket's
 * requests are assumed uniformly spread, and only the fraction still inside
 * the trailing window is counted. This closes the fixed-window boundary hole
 * (a full burst just before the boundary plus another just after) at the cost
 * of two counter reads instead of one true log of timestamps.
 *
 * On admission, the store increments the current counter with a 2x-window
 * TTL so it survives as the next window's previous bucket. Report the
 * remaining requests after that charge if this is the tightest quota.
 * A refusal reports this quota without incrementing its counter.
 *
 * Storage failure semantics are chosen per call site: by default a failed
 * counter read/write logs and fails open, keeping cheap traffic flowing
 * through a KV outage. Costly or side-effecting operations pass
 * `failClosed: true`, which turns a missing KV binding or a storage error
 * into a 503 — an unmetered request to a paid upstream is worse than a
 * refused one.
 *
 * @param c - Request context; c.var.kv must be populated by kvStoreMiddleware.
 * @param identifier - Counter scope: client IP for anonymous traffic, API key
 *   id for keyed traffic.
 * @param maxRequests - Maximum admitted requests per window; the auth
 *   middleware passes API_KEY_MAX_REQUESTS.
 * @param options - failClosed: reject with 503 instead of admitting when the
 *   counter store is unavailable.
 * @returns Resolves once the request is admitted and the counter incremented.
 * @throws AppError RATE_LIMITED (429) with a Retry-After header when the
 *   estimated count has reached maxRequests; AppError SERVICE_UNAVAILABLE
 *   (503) when failClosed is set and the counter store is unavailable.
 */
export async function enforceRateLimit(
  c: Context<{ Bindings: Env }>,
  identifier: string,
  maxRequests: number,
  options: {
    failClosed?: boolean;
    windowMs?: number;
    metricTier?: string;
    /** Counts in this instance's memory when the counter store is unavailable. */
    fallback?: InProcessRateLimiter;
    /**
     * Told, on a refusal the counter store decided, the earliest instant this
     * identifier could be admitted again and the end of the current bucket,
     * so a cached refusal can report the same reset time.
     */
    onRefused?: (admitAtMs: number, resetAtMs: number) => void;
  } = {}
): Promise<void> {
  const kv = c.var.kv?.rateLimits;
  if (!kv) {
    if (options.failClosed) {
      getLogger().error(
        { event: "sdp_api_rate_limit_unavailable", identifier, reason: "kv_missing" },
        "Rate limit store unavailable; failing closed"
      );
      throw serviceUnavailable("Rate limiting is unavailable; request refused");
    }
    options.fallback?.enforce(c, identifier, maxRequests, options.windowMs ?? RATE_LIMIT_WINDOW_MS);
    return;
  }

  const windowMs = options.windowMs ?? RATE_LIMIT_WINDOW_MS;
  const now = Date.now();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const previousWindowStart = windowStart - windowMs;

  const windowKey = getWindowKey(identifier, windowStart);
  const previousWindowKey = getWindowKey(identifier, previousWindowStart);

  const elapsed = now - windowStart;
  const previousWeight = Math.max(0, 1 - elapsed / windowMs);

  const admission = await kv
    .admitSlidingWindow(windowKey, previousWindowKey, {
      maxRequests,
      previousWeight,
      expirationTtl: Math.ceil((windowMs * 2) / 1000),
    })
    .catch((err) => {
      getLogger().error({ error: err, identifier }, "Failed to update rate limit");
      return null;
    });

  if (!admission) {
    if (options.failClosed) {
      getLogger().error(
        { event: "sdp_api_rate_limit_unavailable", identifier, reason: "storage_error" },
        "Rate limit store unavailable; failing closed"
      );
      throw serviceUnavailable("Rate limiting is unavailable; request refused");
    }
    options.fallback?.enforce(c, identifier, maxRequests, windowMs);
    return;
  }

  const estimatedCount = admission.current + admission.previous * previousWeight;

  const windowEndMs = windowStart + windowMs;
  reportRateLimit(c, {
    admitted: admission.admitted,
    limit: maxRequests,
    remaining: Math.max(0, Math.floor(maxRequests - estimatedCount)),
    resetAtMs: windowEndMs,
  });

  if (!admission.admitted) {
    options.onRefused?.(
      nextAdmissionAt({ maxRequests, windowStart, windowMs, admission }),
      windowEndMs
    );
    const retryAfter = Math.max(1, Math.ceil((windowEndMs - now) / 1000));
    c.header("Retry-After", retryAfter.toString());
    getLogger().warn(
      {
        event: "sdp_api_rate_limit_rejected",
        tier: options.metricTier ?? "default",
        method: c.req.method,
        route: routePath(c, -1) || "unmatched",
        limit: maxRequests,
      },
      "Rate limit rejected request"
    );
    throw rateLimited(`Rate limit exceeded. Retry after ${retryAfter} seconds.`);
  }
}

/**
 * Pre-auth rate limiting middleware. Paths matching an exempt pattern pass
 * straight through (exact, segment-prefix, or single-segment `*` wildcard —
 * see matchesFreePath; bare `startsWith` would mis-skip the whole API when
 * `/` is listed). For everything else, on an AUTHENTICATED_PATHS mount:
 * verified Clerk dashboard JWTs get a generous per-user limit (not an
 * exemption — see CLERK_USER_MAX_REQUESTS), and requests presenting an API key
 * get the high per-IP backstop (their real limit is enforced per key after
 * auth via enforceRateLimit). Everything else, any credential on any other
 * path included, gets the anonymous per-IP limit; a payment link's status read
 * gets the same limit in a bucket of its own.
 *
 * Both per-IP limits count in this instance's memory while the shared counter
 * store is down (keyedIpBackstopFallback, anonymousFallback), so neither runs
 * unmetered during an outage.
 *
 * Requires c.var.kv to be populated (by kvStoreMiddleware) on non-exempt
 * paths, so every path kv-store skips must be listed here too — the
 * `c.var.kv.rateLimits` deref has no guard.
 *
 * @param paths - Path patterns exempt from rate limiting.
 * @returns Hono middleware that admits or 429s the request before calling next.
 * @throws AppError RATE_LIMITED (429) from the returned middleware when the
 *   applicable per-IP limit is exceeded.
 */
export function skipRateLimitPaths(...paths: string[]) {
  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    if (matchesFreePath(c.req.path, paths)) {
      await next();
      return;
    }

    const authenticatedPath = matchesFreePath(c.req.path, AUTHENTICATED_PATHS);
    const bearerToken = extractBearerToken(c);
    if (
      authenticatedPath &&
      bearerToken &&
      looksLikeJwt(bearerToken) &&
      looksLikeClerkJwt(bearerToken, c.env)
    ) {
      const clerkUserId = await verifiedClerkUserId(c, bearerToken);
      if (clerkUserId) {
        // Per user, not per IP: an office behind one NAT address is many people, and
        // the dashboard's own background polling would otherwise pool against them.
        await enforceRateLimit(c, `clerk:${clerkUserId}`, CLERK_USER_MAX_REQUESTS);
        await next();
        return;
      }
      // A JWT-shaped token that fails verification falls through to the anonymous
      // limit below, which is what bounds signature-spray against the JWKS check.
    }

    const clientIp = getClientIp(c) ?? "unknown";
    if (authenticatedPath && presentsApiKey(c)) {
      await enforceRateLimit(c, clientIp, KEYED_IP_BACKSTOP_MAX_REQUESTS, {
        fallback: keyedIpBackstopFallback,
      });
    } else if (c.req.method === "GET" && matchesFreePath(c.req.path, [PAY_LINK_STATUS_PATH])) {
      await enforceRateLimit(c, payLinkStatusIdentifier(clientIp), ANONYMOUS_MAX_REQUESTS, {
        metricTier: "pay_link_status",
        fallback: payLinkStatusFallback,
      });
    } else {
      await enforceRateLimit(c, clientIp, ANONYMOUS_MAX_REQUESTS, {
        metricTier: "anonymous_default",
        fallback: anonymousFallback,
      });
    }
    await next();
  };
}

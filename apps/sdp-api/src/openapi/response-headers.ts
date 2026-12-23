import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { isIdempotencyUnstoredStatus } from "@sdp/types/idempotency";
import { z } from "zod";
import { KV_FREE_PATHS, matchesFreePath } from "@/middleware/path-match";
import {
  errorResponses,
  type IdempotencyDocumentation,
  idempotencyPolicies,
} from "./paths/helpers";
import { errorResponseSchema } from "./schemas/base";

/** Refusals before commitment and rerunnable failures leave no answer to replay. */
function canReplay(policy: IdempotencyDocumentation, status: number): boolean {
  // The body limit refuses an oversized request before any route runs.
  if (status === 413) return false;
  // A key mismatch is rejected before the handler can store a response.
  if (status === 422) return policy.storesSigningRefusal === true;
  if (status >= 500) {
    return policy.serverErrors === "store" || policy.committedServerErrors !== undefined;
  }
  if (!isIdempotencyUnstoredStatus(status)) return true;
  // Transfers and batches can still fail after writing a record. Authentication,
  // authorization and quota checks happen before that write.
  return policy.storesAnswerAfterRecord === true && (status === 400 || status === 409);
}

/** Apply the middleware contract before generation, keeping each route's own error schemas. */
export function registerResponseHeaders(registry: OpenAPIRegistry): void {
  const quota = {
    "X-RateLimit-Limit": registry.registerComponent("headers", "X-RateLimit-Limit", {
      description:
        "Requests per window for the quota with the fewest requests left, or the quota that refused this request. Ties favor the smaller limit.",
      schema: { type: "integer", minimum: 1 },
    }).ref,
    "X-RateLimit-Remaining": registry.registerComponent("headers", "X-RateLimit-Remaining", {
      description: "Estimated requests left for that quota after this request, rounded down.",
      schema: { type: "integer", minimum: 0 },
    }).ref,
    "X-RateLimit-Reset": registry.registerComponent("headers", "X-RateLimit-Reset", {
      description:
        "End of the reported quota's counting window in Unix seconds. A shared IP limit can last longer.",
      schema: { type: "integer", format: "int64", minimum: 0 },
    }).ref,
  };
  const retry = registry.registerComponent("headers", "Retry-After", {
    description:
      "Minimum wait in seconds for API quota refusals or transient outages. On keyed requests, also applies to `409 IDEMPOTENCY_KEY_IN_FLIGHT`. Edge responses can omit it.",
    schema: { type: "integer", minimum: 1 },
  }).ref;
  const replay = registry.registerComponent("headers", "Idempotent-Replayed", {
    description:
      "Present only when SDP answers a retry with the same `Idempotency-Key` from a saved response or the original record. A saved error can replay too. A key mismatch never replays.",
    schema: { type: "boolean", enum: [true] },
  }).ref;

  // Rate limiting and authentication can refuse a request before its handler runs.
  const defaults = errorResponses(errorResponseSchema.openapi("MiddlewareError"), [429, 503]);
  for (const definition of registry.definitions) {
    if (definition.type !== "route") continue;
    const { route } = definition;
    if (matchesFreePath(route.path, KV_FREE_PATHS)) continue;
    const requestHeaders = route.request?.headers;
    const policy =
      requestHeaders instanceof z.ZodObject ? idempotencyPolicies.get(requestHeaders) : undefined;
    route.responses = { ...defaults, ...route.responses };
    for (const [code, response] of Object.entries(route.responses)) {
      if ("$ref" in response || response.headers instanceof z.ZodObject) {
        throw new Error(`Cannot merge middleware headers into ${route.path} ${code}`);
      }
      const status = Number(code);
      const headers: NonNullable<typeof response.headers> = { ...quota };
      if (status === 429 || status === 503 || (status === 409 && policy)) {
        headers["Retry-After"] = retry;
      }
      if (policy && canReplay(policy, status)) headers["Idempotent-Replayed"] = replay;
      route.responses[code] = { ...response, headers: Object.assign(headers, response.headers) };
    }
  }
}

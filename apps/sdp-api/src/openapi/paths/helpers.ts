import type { IdempotencyKeyMode } from "@sdp/types/idempotency";
import { z } from "zod";
import { idempotencyKeyHeaderSchema } from "@/openapi/schemas/base";

/**
 * The OpenAPI extension naming the group an operation sits in within its tag: the API reference
 * shows a family's groups as folders of its operations (apps/sdp-docs). A tag's operations name
 * one each or none, and its groups appear in the order its operations first name them
 * (`buildApiReference`).
 */
export const DOCS_GROUP = "x-sdp-group";

export const jsonContent = (schema: z.ZodTypeAny) => ({
  "application/json": { schema },
});

export const optionalIdempotencyHeaders = z.object({
  "Idempotency-Key": idempotencyKeyHeaderSchema.optional(),
});

/**
 * How a route's `idempotent({ key, serverErrors, recovery })` step behaves
 * (ADR 0009), restated for its OpenAPI header. `spec.test.ts` checks that every
 * route's documented header matches the mode and recovery its chain declares.
 */
export interface IdempotencyDocumentation {
  key: IdempotencyKeyMode;
  serverErrors: "store" | "rerun";
  /**
   * The chain declares `recovery: "record"` (it mounts `replayFromRecord`), so
   * a retry after the original never recorded its outcome is answered from the
   * domain row instead of 409 `IDEMPOTENCY_KEY_OUTCOME_UNKNOWN`.
   */
  recovery?: "record";
  /**
   * The handler marks its domain row written (`markIdempotencyCommitted`), so
   * from then on known statuses below 500 are stored: transfers and batches.
   */
  storesAnswerAfterRecord?: boolean;
  /** The handler can return a stored 422 in addition to a pre-handler key mismatch. */
  storesSigningRefusal?: true;
  /** A committed operation stores its answer. A failed transfer recovers the status from its row. */
  committedServerErrors?: "store" | "recover";
  /**
   * The route's authorize step marks a 5xx rerunnable when the custody
   * provider dedupes on the request id (`markIdempotencyRerunnable`,
   * `WALLET_CREATE_DEDUPE`): wallet create.
   */
  rerunsWhenProviderDedupes?: boolean;
}

/** Keep retry guidance specific to the middleware mode on this operation. */
function idempotencyKeyDescription(mode: IdempotencyDocumentation): string {
  const format =
    "Use 1–255 printable ASCII characters per request. Reuse the same key and credential on retries. Changing the request within 24 hours returns `422`.";
  const interrupted = describeInterruptedRetry(mode);
  const guide = "[Retry and recovery rules](/docs/developing-with-sdp/idempotency)";
  return [format, describeServerErrorRetry(mode), interrupted, guide].join(" ");
}

function describeInterruptedRetry(mode: IdempotencyDocumentation): string {
  if (mode.recovery === "record") return "Interrupted requests recover from the original record.";
  if (mode.serverErrors === "rerun")
    return "Once an interrupted request's lease and renewal window expire, the same key can run it again.";
  return "For `409 IDEMPOTENCY_KEY_OUTCOME_UNKNOWN`, verify the outcome before starting a new request.";
}

function describeServerErrorRetry(mode: IdempotencyDocumentation): string {
  if (mode.committedServerErrors === "store") {
    return "Retry a `5xx` with the same key. If the error replays, check the operation with `GET`.";
  }
  if (mode.committedServerErrors === "recover") {
    return "Retry a `5xx` with the same key. A failed transfer can replay its recorded error status and code, including a `5xx`.";
  }
  if (mode.rerunsWhenProviderDedupes) {
    return "After a `5xx`, check for an existing wallet before retrying unless the provider deduplicates requests.";
  }
  if (mode.storesAnswerAfterRecord) {
    return "Retry a `5xx` with the same key. Recorded failures below `500` replay the original error.";
  }
  return mode.serverErrors === "rerun"
    ? "Retry a `5xx` with the same key."
    : "A `5xx` replays the original error. Check the outcome before using a new key.";
}

/** Keep the route's replay policy with its request schema, out of the published JSON. */
export const idempotencyPolicies = z.registry<IdempotencyDocumentation>();

/**
 * Request headers for a route whose chain mounts `idempotent()`
 * (ADR 0009): required when the route moves money, optional otherwise. Routes
 * outside `stable` that keep their own key handling use
 * `optionalIdempotencyHeaders`.
 */
export function declaredIdempotencyHeaders(declared: IdempotencyDocumentation) {
  const description = idempotencyKeyDescription(declared);
  return z
    .object({
      "Idempotency-Key":
        declared.key === "required"
          ? idempotencyKeyHeaderSchema.openapi({ description })
          : idempotencyKeyHeaderSchema.optional().openapi({ description }),
    })
    .register(idempotencyPolicies, declared);
}

/** Keep route-specific recovery steps beside the status they apply to. */
export const errorResponses = <Code extends number>(
  schema: z.ZodTypeAny,
  codes: Code[],
  descriptions: Partial<Record<NoInfer<Code>, string>> = {}
) =>
  Object.fromEntries(
    codes.map((code) => [
      code,
      {
        description: descriptions[code] ?? "Error",
        content: jsonContent(schema),
      },
    ])
  );

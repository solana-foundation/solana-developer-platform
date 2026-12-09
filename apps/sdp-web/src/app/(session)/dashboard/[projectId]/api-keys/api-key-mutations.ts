import { z } from "zod";
import { type DashboardFetchResult, dashboardFetch } from "@/lib/dashboard-fetch";
import { type ApiAnswer, fetchResultAnswer, isOutcomeUnknownAnswer } from "@/lib/idempotency";
import { parseAllowedIps } from "@/lib/ip-allowlist-input";
import { type ApiKeyAuthoringDraft, buildEndpointWalletPayload } from "./api-key-authoring";
import { API_KEYS_ROUTE, apiKeyRoute } from "./api-keys.data";

/**
 * Why a request did not land. `outcomeUnknown` is an answer that says nothing about the write
 * (none, a 5xx, an unreadable body, or a 409 `IDEMPOTENCY_KEY_OUTCOME_UNKNOWN`): it may have run.
 */
export type ApiKeyRequestFailure =
  | { kind: "refused"; error: string }
  | { kind: "outcomeUnknown"; error: string; answer: ApiAnswer };

export type ApiKeyDraftFailure = ApiKeyRequestFailure | { kind: "invalidExpiration" };

export type ApiKeyMutationResult<T, F = ApiKeyRequestFailure> =
  | { ok: true; value: T }
  | { ok: false; failure: F };

const issuedKeySchema = z.object({
  id: z.string(),
  name: z.string(),
  key: z.string().min(1),
  keyPrefix: z.string(),
});

/** A key with its secret, as create and rotate answer once. */
export type IssuedApiKey = z.infer<typeof issuedKeySchema>;

const issuedKeyAnswerSchema = z.object({ data: z.object({ apiKey: issuedKeySchema }) });

const updatedKeyAnswerSchema = z.object({ data: z.object({ success: z.literal(true) }) });

const revokeAnswerSchema = z.object({
  data: z.object({
    recurringPayments: z
      .object({ canceled: z.array(z.string()), failed: z.array(z.string()) })
      .nullable(),
  }),
});

/** How many of the key's recurring payments a revoke canceled; null when none were asked to be. */
export type RevokedRecurringPayments = { canceled: number; failed: number } | null;

function isUnknownOutcome(apiAnswer: ApiAnswer): boolean {
  return apiAnswer.status === null || apiAnswer.status >= 500 || isOutcomeUnknownAnswer(apiAnswer);
}

function answer<S extends z.ZodType, T>(
  result: DashboardFetchResult<unknown>,
  schema: S,
  pick: (data: z.output<S>) => T
): ApiKeyMutationResult<T> {
  if (!result.ok) {
    const apiAnswer = fetchResultAnswer(result);
    return {
      ok: false,
      failure: isUnknownOutcome(apiAnswer)
        ? { kind: "outcomeUnknown", error: result.error, answer: apiAnswer }
        : { kind: "refused", error: result.error },
    };
  }
  const parsed = schema.safeParse(result.data);
  if (parsed.success) return { ok: true, value: pick(parsed.data) };
  // A success whose body is not the answer: the write ran, but what it made cannot be read.
  return {
    ok: false,
    failure: {
      kind: "outcomeUnknown",
      error: z.prettifyError(parsed.error),
      answer: fetchResultAnswer({ ...result, unreadable: true }),
    },
  };
}

function parseOptionalExpiration(value: string): string | null | "invalid" {
  if (!value.trim()) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "invalid";
  return parsed.toISOString();
}

export async function createApiKey(
  draft: ApiKeyAuthoringDraft
): Promise<ApiKeyMutationResult<IssuedApiKey, ApiKeyDraftFailure>> {
  const expiresAt = parseOptionalExpiration(draft.expiresAt);
  if (expiresAt === "invalid") return { ok: false, failure: { kind: "invalidExpiration" } };
  const allowedIps = parseAllowedIps(draft.allowedIps);
  const result = await dashboardFetch<unknown>(API_KEYS_ROUTE, {
    method: "POST",
    body: {
      name: draft.name.trim(),
      grants: draft.grants,
      ...buildEndpointWalletPayload(draft),
      // JSON drops an undefined field: no expiry or allowlist is sent as none.
      expiresAt: expiresAt ?? undefined,
      allowedIps: allowedIps.length > 0 ? allowedIps : undefined,
    },
  });
  return answer(result, issuedKeyAnswerSchema, (data) => data.data.apiKey);
}

export async function updateApiKey(
  keyId: string,
  draft: ApiKeyAuthoringDraft,
  grantsTouched: boolean
): Promise<ApiKeyMutationResult<null, ApiKeyDraftFailure>> {
  const expiresAt = parseOptionalExpiration(draft.expiresAt);
  if (expiresAt === "invalid") return { ok: false, failure: { kind: "invalidExpiration" } };
  const allowedIps = parseAllowedIps(draft.allowedIps);
  const result = await dashboardFetch<unknown>(apiKeyRoute(keyId), {
    method: "PATCH",
    body: {
      name: draft.name.trim(),
      expiresAt,
      // An empty allowlist clears it: the key may be used from any address.
      allowedIps: allowedIps.length > 0 ? allowedIps : null,
      // `walletScope: "all"` alone resets the key to every wallet. The API refuses it
      // next to any wallet field, null included.
      ...buildEndpointWalletPayload(draft),
      // Untouched grants are left out (JSON drops undefined), so the key keeps them,
      // including a grant this deployment does not offer.
      grants: grantsTouched ? draft.grants : undefined,
    },
  });
  return answer(result, updatedKeyAnswerSchema, () => null);
}

export async function rotateApiKey(keyId: string): Promise<ApiKeyMutationResult<IssuedApiKey>> {
  const result = await dashboardFetch<unknown>(`${apiKeyRoute(keyId)}/rotate`, {
    method: "POST",
    body: {},
  });
  return answer(result, issuedKeyAnswerSchema, (data) => data.data.apiKey);
}

export async function revokeApiKey(input: {
  keyId: string;
  confirmation: string;
  cancelRecurringPayments: boolean;
}): Promise<ApiKeyMutationResult<RevokedRecurringPayments>> {
  const result = await dashboardFetch<unknown>(apiKeyRoute(input.keyId), {
    method: "DELETE",
    body: {
      confirmation: input.confirmation.trim(),
      cancelRecurringPayments: input.cancelRecurringPayments,
    },
  });
  return answer(result, revokeAnswerSchema, (data) => {
    const recurring = data.data.recurringPayments;
    return recurring === null
      ? null
      : { canceled: recurring.canceled.length, failed: recurring.failed.length };
  });
}

import type { Action } from "@sdp/types/actions";
import type { ApiKeyWalletScope } from "@sdp/types/api-keys";
import { z } from "zod";
import { type DashboardFetchResult, dashboardFetch } from "@/lib/dashboard-fetch";
import { type ApiAnswer, fetchResultAnswer, isOutcomeUnknownAnswer } from "@/lib/idempotency";
import { parseAllowedIps } from "@/lib/ip-allowlist-input";
import {
  type ApiKeyAuthoringDraft,
  buildEndpointWalletPayload,
  type EndpointWalletPayload,
} from "./api-key-authoring";
import { API_KEYS_ROUTE, apiKeyRoute } from "./api-keys.data";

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
      expiresAt: expiresAt ?? undefined,
      allowedIps: allowedIps.length > 0 ? allowedIps : undefined,
    },
  });
  return answer(result, issuedKeyAnswerSchema, (data) => data.data.apiKey);
}

export type ApiKeySectionPatch =
  | { section: "details"; name: string; expiresAt: string; description: string }
  | { section: "access"; grants: Action[] }
  | { section: "wallets"; walletScope: ApiKeyWalletScope; selectedWalletIds: string[] }
  | { section: "allowedIps"; allowedIps: string };

type ApiKeyUpdateBody =
  | { name: string; expiresAt: string | null; description: string | null }
  | { grants: Action[] }
  | EndpointWalletPayload
  | { allowedIps: string[] | null };

function sectionPatchBody(patch: ApiKeySectionPatch): ApiKeyUpdateBody | "invalidExpiration" {
  switch (patch.section) {
    case "details": {
      const expiresAt = parseOptionalExpiration(patch.expiresAt);
      if (expiresAt === "invalid") return "invalidExpiration";
      const description = patch.description.trim();
      return {
        name: patch.name.trim(),
        expiresAt,
        description: description.length > 0 ? description : null,
      };
    }
    case "access":
      return { grants: patch.grants };
    case "wallets":
      return buildEndpointWalletPayload(patch);
    case "allowedIps": {
      const allowedIps = parseAllowedIps(patch.allowedIps);
      return { allowedIps: allowedIps.length > 0 ? allowedIps : null };
    }
    default: {
      const unknownPatch: never = patch;
      throw new Error(`Unknown API key section: ${JSON.stringify(unknownPatch)}`);
    }
  }
}

export async function updateApiKey(
  keyId: string,
  patch: ApiKeySectionPatch
): Promise<ApiKeyMutationResult<null, ApiKeyDraftFailure>> {
  const body = sectionPatchBody(patch);
  if (body === "invalidExpiration") return { ok: false, failure: { kind: "invalidExpiration" } };
  const result = await dashboardFetch<unknown>(apiKeyRoute(keyId), { method: "PATCH", body });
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

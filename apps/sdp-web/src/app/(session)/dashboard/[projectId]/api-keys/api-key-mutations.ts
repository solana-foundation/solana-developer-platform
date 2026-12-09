import { z } from "zod";
import type { useTranslations } from "@/i18n/provider";
import { type DashboardFetchResult, dashboardFetch } from "@/lib/dashboard-fetch";
import { parseAllowedIps } from "@/lib/ip-allowlist-input";
import { type ApiKeyAuthoringDraft, buildEndpointWalletPayload } from "./api-key-authoring";
import { API_KEYS_ROUTE, apiKeyRoute } from "./api-keys.data";

type Translate = ReturnType<typeof useTranslations>;

export type ApiKeyMutationResult<T> = { ok: true; value: T } | { ok: false; error: string };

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

function answer<S extends z.ZodType, T>(
  result: DashboardFetchResult<unknown>,
  schema: S,
  pick: (data: z.output<S>) => T
): ApiKeyMutationResult<T> {
  if (!result.ok) return { ok: false, error: result.error };
  const parsed = schema.safeParse(result.data);
  return parsed.success
    ? { ok: true, value: pick(parsed.data) }
    : { ok: false, error: z.prettifyError(parsed.error) };
}

function parseOptionalExpiration(value: string): string | null | "invalid" {
  if (!value.trim()) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "invalid";
  return parsed.toISOString();
}

type DraftFields = { name: string; expiresAt: string | null; allowedIps: string[] };

function validateAuthoringDraft(
  draft: ApiKeyAuthoringDraft,
  t: Translate
): ApiKeyMutationResult<DraftFields> {
  const name = draft.name.trim();
  if (!name) return { ok: false, error: t("DashboardCustody.apiKeyNameRequired") };
  if (draft.grants.length === 0) {
    return { ok: false, error: t("DashboardCustody.apiKeyGrantsRequired") };
  }
  const expiresAt = parseOptionalExpiration(draft.expiresAt);
  if (expiresAt === "invalid") {
    return { ok: false, error: t("DashboardCustody.invalidExpirationDate") };
  }
  return { ok: true, value: { name, expiresAt, allowedIps: parseAllowedIps(draft.allowedIps) } };
}

export async function createApiKey(
  draft: ApiKeyAuthoringDraft,
  t: Translate
): Promise<ApiKeyMutationResult<IssuedApiKey>> {
  const fields = validateAuthoringDraft(draft, t);
  if (!fields.ok) return fields;
  const { name, expiresAt, allowedIps } = fields.value;
  const result = await dashboardFetch<unknown>(API_KEYS_ROUTE, {
    method: "POST",
    body: {
      name,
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
  grantsTouched: boolean,
  t: Translate
): Promise<ApiKeyMutationResult<null>> {
  const fields = validateAuthoringDraft(draft, t);
  if (!fields.ok) return fields;
  const { name, expiresAt, allowedIps } = fields.value;
  const result = await dashboardFetch<unknown>(apiKeyRoute(keyId), {
    method: "PATCH",
    body: {
      name,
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

export async function revokeApiKey(
  input: {
    keyId: string;
    keyName: string;
    confirmation: string;
    cancelRecurringPayments: boolean;
  },
  t: Translate
): Promise<ApiKeyMutationResult<string>> {
  const keyName = input.keyName.trim();
  const confirmation = input.confirmation.trim();
  if (confirmation !== keyName) {
    return { ok: false, error: t("DashboardCustody.apiKeyConfirmationMismatch") };
  }
  const result = await dashboardFetch<unknown>(apiKeyRoute(input.keyId), {
    method: "DELETE",
    body: { confirmation, cancelRecurringPayments: input.cancelRecurringPayments },
  });
  return answer(result, revokeAnswerSchema, (data) => {
    const deactivated = t("DashboardCustody.apiKeyDeactivated", { name: keyName });
    const recurring = data.data.recurringPayments;
    // The key is revoked either way; a payment that could not be canceled is
    // reported so it can be canceled on its own.
    return recurring === null
      ? deactivated
      : `${deactivated} ${t("DashboardCustody.apiKeyRecurringCanceled", {
          canceled: recurring.canceled.length,
          failed: recurring.failed.length,
        })}`;
  });
}

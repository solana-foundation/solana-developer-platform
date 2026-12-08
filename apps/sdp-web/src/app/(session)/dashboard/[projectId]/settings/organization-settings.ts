import { z } from "zod";
import { dashboardFetch } from "@/lib/dashboard-fetch";
import { IDEMPOTENCY_KEY_HEADER } from "@/lib/idempotency";
import { parseAllowedIps } from "@/lib/ip-allowlist-input";

/** The organization read; an absent allowlist is an unrestricted one. */
export const organizationAllowlistSchema = z
  .object({
    settings: z.object({ allowedIpAddresses: z.array(z.string()).optional() }).nullable(),
  })
  .transform((organization) => organization.settings?.allowedIpAddresses ?? []);

function saveResultSchema<TValue extends z.ZodType>(valueSchema: TValue) {
  return z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), value: valueSchema }),
    z.object({ ok: z.literal(false), error: z.string() }),
  ]);
}

/** The organization read, for its name; SDP owns it and Clerk's copy follows a rename. */
export const organizationNameSchema = z
  .object({ name: z.string() })
  .transform((organization) => organization.name);

const allowlistSaveResultSchema = saveResultSchema(z.array(z.string()));
const nameSaveResultSchema = saveResultSchema(z.string());

// `answerSchema` reads sdp-api's organization into the saved setting; `resultSchema` checks that
// setting as the save's value, so the two never parse each other's shape.
async function patchOrganization<TResult extends z.ZodType>(
  organizationId: string,
  body: { settings: { allowedIpAddresses: string[] } } | { name: string },
  idempotencyKey: string,
  answerSchema: z.ZodType,
  resultSchema: TResult
): Promise<z.output<TResult>> {
  const result = await dashboardFetch<unknown>(
    `/api/dashboard/organizations/${encodeURIComponent(organizationId)}`,
    {
      method: "PATCH",
      headers: { [IDEMPOTENCY_KEY_HEADER]: idempotencyKey },
      body,
    }
  );
  if (!result.ok) return resultSchema.parse({ ok: false, error: result.error });
  const answer = z.object({ data: answerSchema }).safeParse(result.data);
  return resultSchema.parse(
    answer.success
      ? { ok: true, value: answer.data.data }
      : { ok: false, error: z.prettifyError(answer.error) }
  );
}

/**
 * Replaces the organization's API-key IP allowlist; an empty value clears it. The API
 * canonicalizes each entry, so the saved list is the one it returns.
 */
export function saveOrganizationIpAllowlist(
  organizationId: string,
  value: string,
  idempotencyKey: string
): Promise<z.output<typeof allowlistSaveResultSchema>> {
  return patchOrganization(
    organizationId,
    { settings: { allowedIpAddresses: parseAllowedIps(value) } },
    idempotencyKey,
    organizationAllowlistSchema,
    allowlistSaveResultSchema
  );
}

/** Renames the organization; the saved name is the API's, which trims it. */
export function saveOrganizationName(
  organizationId: string,
  name: string,
  idempotencyKey: string
): Promise<z.output<typeof nameSaveResultSchema>> {
  return patchOrganization(
    organizationId,
    { name },
    idempotencyKey,
    organizationNameSchema,
    nameSaveResultSchema
  );
}

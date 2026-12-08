import { cache } from "react";
import { z } from "zod";
import { createOrgSdpApiClient } from "@/lib/sdp-api";
import { readableApiError } from "@/lib/sdp-api-error";
import { alertEmailPreferencesSchema } from "./alert-email-preferences";
import { resolveOrganizationId } from "./organization-id";
import { organizationAllowlistSchema, organizationNameSchema } from "./organization-settings";

const loadFailureSchema = z.object({ ok: z.literal(false), error: z.string() });

const organizationIpAllowlistLoadSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), organizationId: z.string(), allowedIps: z.array(z.string()) }),
  loadFailureSchema,
]);

const alertEmailPreferencesLoadSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), mutedTopics: z.array(z.string()) }),
  loadFailureSchema,
]);

const organizationNameLoadSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), organizationId: z.string(), name: z.string() }),
  loadFailureSchema,
]);

/** SDP's name for an admin to rename, or why it could not be read. */
export type OrganizationNameLoad = z.infer<typeof organizationNameLoadSchema>;

/** One organization read per server render, shared by every settings section. */
const fetchOrganization = cache(async () => {
  const client = await createOrgSdpApiClient();
  const organizationId = await resolveOrganizationId(client);
  const organization = await client.fetch<unknown>(
    `/v1/organizations/${encodeURIComponent(organizationId)}`
  );
  return { organizationId, organization };
});

async function readOrganization<T>(
  settingSchema: z.ZodType<T>
): Promise<{ organizationId: string; setting: T }> {
  const { organizationId, organization } = await fetchOrganization();
  return { organizationId, setting: settingSchema.parse(organization) };
}

/** The organization-wide API-key IP allowlist; empty when unrestricted. */
export async function loadOrganizationIpAllowlist(): Promise<
  z.infer<typeof organizationIpAllowlistLoadSchema>
> {
  try {
    const { organizationId, setting } = await readOrganization(organizationAllowlistSchema);
    return { ok: true, organizationId, allowedIps: setting };
  } catch (error) {
    return { ok: false, error: readableApiError(error) };
  }
}

/** The topics the signed-in admin turned off for themselves in this organization. */
export async function loadAlertEmailPreferences(): Promise<
  z.infer<typeof alertEmailPreferencesLoadSchema>
> {
  try {
    const client = await createOrgSdpApiClient();
    const answer = await client.fetch<unknown>("/v1/members/me/alert-emails");
    return { ok: true, mutedTopics: alertEmailPreferencesSchema.parse(answer) };
  } catch (error) {
    return { ok: false, error: readableApiError(error) };
  }
}

export async function loadOrganizationName(): Promise<OrganizationNameLoad> {
  try {
    const { organizationId, setting } = await readOrganization(organizationNameSchema);
    return { ok: true, organizationId, name: setting };
  } catch (error) {
    return { ok: false, error: readableApiError(error) };
  }
}

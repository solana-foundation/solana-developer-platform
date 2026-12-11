"use server";

import { ORGANIZATION_ALREADY_CREATED_REASON } from "@sdp/types/organizations";
import { z } from "zod";
import { createSignupSdpApiClient, SdpApiResponseError } from "@/lib/sdp-api";
import { readableApiError } from "@/lib/sdp-api-error";

export type CreateOrganizationResult =
  | { ok: true; clerkOrganizationId: string }
  | {
      ok: false;
      error: string;
      /** The organization the person already created and still belongs to, when that is the refusal. */
      alreadyCreated?: CreatedOrganization;
    };

/** The organization a person created, as the refusal of a second one names it. */
export type CreatedOrganization = { organizationId: string; organizationName: string };

const createdOrganizationSchema = z.object({ clerkOrganizationId: z.string() });

const alreadyCreatedSchema = z.object({
  error: z.object({
    details: z.object({
      reason: z.literal(ORGANIZATION_ALREADY_CREATED_REASON),
      organizationName: z.string(),
      organizationId: z.string(),
    }),
  }),
});

/**
 * The organization a 409 says the person already created, if that is what it says.
 *
 * @param error - The thrown API error.
 * @returns It, or null.
 */
function alreadyCreatedOrganization(error: unknown): CreatedOrganization | null {
  if (!(error instanceof SdpApiResponseError) || error.status !== 409) return null;
  try {
    const parsed = alreadyCreatedSchema.safeParse(JSON.parse(error.responseBody));
    if (!parsed.success) return null;
    const { organizationId, organizationName } = parsed.data.error.details;
    return { organizationId, organizationName };
  } catch {
    return null;
  }
}

/**
 * Creates the signed-in person's organization in SDP (ADR 0012). The session
 * names no organization SDP links; the caller makes the returned Clerk
 * organization active. Repeating it with the same name finishes or returns the same
 * organization, so the form may resubmit after a failure. With
 * `organizationId` it only reopens that organization, and is refused once the
 * person no longer holds it.
 *
 * @param name - The organization's name.
 * @param organizationId - The organization to reopen, from an earlier refusal.
 * @returns The Clerk organization to make active, or the API's refusal, naming
 * the organization the person already created when that is why.
 */
export async function createOrganization(
  name: string,
  organizationId?: string
): Promise<CreateOrganizationResult> {
  const parsedName = z.string().trim().min(1).max(100).parse(name);
  try {
    const client = await createSignupSdpApiClient();
    const created = createdOrganizationSchema.parse(
      await client.fetch<unknown>("/v1/organizations", {
        method: "POST",
        body: JSON.stringify(
          organizationId === undefined ? { name: parsedName } : { name: parsedName, organizationId }
        ),
      })
    );
    return { ok: true, clerkOrganizationId: created.clerkOrganizationId };
  } catch (error) {
    const alreadyCreated = alreadyCreatedOrganization(error);
    return alreadyCreated
      ? { ok: false, error: readableApiError(error), alreadyCreated }
      : { ok: false, error: readableApiError(error) };
  }
}

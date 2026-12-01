import { z } from "zod";

const providerFlagsSchema = z.record(z.string(), z.boolean());

/**
 * One Earn route an operator enabled for an organization in Clerk
 * (`private_metadata.sdp.earnJurisdictionOverrides`, a list of these).
 *
 * It admits deposits into that route whatever jurisdiction the organization
 * declared: a provider id enables every route that provider fronts, and
 * `provider:providerReference` enables one route; list several for a set. It
 * never lifts a sanctioned jurisdiction or an undeclared one. Removing the
 * entry in Clerk is the only way to retire it.
 */
export const earnJurisdictionOverrideSchema = z.string().min(1);

export type EarnJurisdictionOverride = z.infer<typeof earnJurisdictionOverrideSchema>;

/**
 * The entitlement half of `organizations.settings`: what the organization may
 * use, synced from Clerk metadata. The API loads it once per request during
 * authentication, for every actor, and gates read it from the request context.
 */
export const organizationEntitlementsSchema = z.object({
  enableProductionProject: z.boolean().optional(),
  providerOverrides: z
    .object({
      custody: providerFlagsSchema.optional(),
      compliance: providerFlagsSchema.optional(),
      ramps: providerFlagsSchema.optional(),
    })
    .optional(),
  earnJurisdictionOverrides: z.array(earnJurisdictionOverrideSchema).optional(),
});

export type OrganizationEntitlements = z.infer<typeof organizationEntitlementsSchema>;

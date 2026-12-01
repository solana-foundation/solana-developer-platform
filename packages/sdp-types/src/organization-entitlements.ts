import { z } from "zod";
import { COUNTRY_CODES } from "./countries";

const providerFlagsSchema = z.record(z.string(), z.boolean());

/**
 * One Earn jurisdiction override an operator granted in Clerk
 * (`private_metadata.sdp.earnJurisdictionOverrides`).
 *
 * It admits Earn deposits that the organization's declared jurisdiction would
 * otherwise refuse, and only while the organization still declares
 * `countryCode`: correcting the jurisdiction retires the override instead of
 * carrying a decision made for one country to another. Each `allow` entry is a
 * provider id (every route that provider fronts) or `provider:providerReference`
 * (one route); list several for a set. No override lifts a sanctioned
 * jurisdiction.
 */
export const earnJurisdictionOverrideSchema = z.object({
  countryCode: z.enum(COUNTRY_CODES),
  allow: z.array(z.string().min(1)).min(1),
});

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

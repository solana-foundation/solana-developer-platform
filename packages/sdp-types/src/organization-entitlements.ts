import { z } from "zod";
import { SDP_PREVIEWABLE_MODULES } from "./release-channels";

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
      ramps: providerFlagsSchema.optional(),
    })
    .optional(),
  earnJurisdictionOverrides: z.array(earnJurisdictionOverrideSchema).optional(),
  /**
   * A vetted business (`private_metadata.sdp.earnApiJurisdictionExempt`, `true` only): its API
   * keys deposit into Earn routes whatever jurisdiction it declared, because SDP's jurisdiction
   * check stops at the business and its customers are its own to screen under the Terms. Dashboard
   * sessions stay gated, and a sanctioned or undeclared jurisdiction still refuses. Removing it in
   * Clerk retires it.
   */
  earnApiJurisdictionExempt: z.literal(true).optional(),
  /**
   * An organization SDP's own automation signs in to, such as a canary's
   * (`private_metadata.sdp.testAutomationOrg`, `true` only). It skips what waits for a person: it
   * never owes a Terms of Use acceptance, so the dashboard does not hold it and no updated-terms
   * email reaches it. It never lifts a permission, a limit or a money check, which automation
   * must meet as a customer does. Removing it in Clerk retires it.
   */
  testAutomationOrg: z.literal(true).optional(),
  /**
   * The `beta` modules this organization may use on a `stable` deployment, its private
   * preview allowlist (`private_metadata.sdp.previewModules` in Clerk). The release channel
   * decides whether a listed module is in preview at all (`isModuleInPrivatePreview`), so an
   * entry for a `stable` or `experimental` module grants nothing. Removing the entry in Clerk
   * closes every route of the module for the organization.
   */
  previewModules: z.array(z.enum(SDP_PREVIEWABLE_MODULES)).optional(),
});

export type OrganizationEntitlements = z.infer<typeof organizationEntitlementsSchema>;

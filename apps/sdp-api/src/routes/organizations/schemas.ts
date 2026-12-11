import { canonicalizeIpRange } from "@sdp/ip/ip-range";
import { ORGANIZATION_NAME_MAX_LENGTH } from "@sdp/types/organizations";
import { z } from "zod";

/** Rebuilt per authenticated request, so bounded; 100 dwarfs any real footprint. */
const MAX_ORGANIZATION_ALLOWED_IPS = 100;

/**
 * Validates and canonicalizes in one pass: an invalid stored entry fails the
 * whole allowlist closed at request time, and the write is the only moment the
 * operator is here to fix it. Canonical form because `203.0.113.5/24` reads as
 * one host but authorizes 256 — the stored list must say what it grants.
 */
const organizationAllowedIpSchema = z.string().transform((value, ctx) => {
  const canonical = canonicalizeIpRange(value);
  if (canonical === null) {
    ctx.addIssue({
      code: "custom",
      message: "Must be a valid IPv4 or IPv6 address or CIDR range",
    });
    return z.NEVER;
  }
  return canonical;
});

/** One rule for a name, at creation and at rename. */
const organizationNameSchema = z.string().trim().min(1).max(ORGANIZATION_NAME_MAX_LENGTH);

export const createOrganizationSchema = z.object({
  name: organizationNameSchema,
  /** Reopens this organization the caller created, and never creates another. */
  organizationId: z.string().trim().min(1).max(100).optional(),
});

export const updateOrgSchema = z.object({
  name: organizationNameSchema.optional(),
  settings: z
    .strictObject({
      defaultEnvironment: z.enum(["sandbox", "production"]).optional(),
      allowedIpAddresses: z
        .array(organizationAllowedIpSchema)
        .max(MAX_ORGANIZATION_ALLOWED_IPS)
        .transform((entries) => [...new Set(entries)])
        .optional(),
    })
    .optional(),
});

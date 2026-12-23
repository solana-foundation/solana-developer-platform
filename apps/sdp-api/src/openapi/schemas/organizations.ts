import { ALERT_EMAIL_TOPICS } from "@sdp/types/admin-alerts";
import { COUNTRY_CODES } from "@sdp/types/countries";
import {
  MAINNET_ACCESS_STATES,
  organizationTermsSchema as organizationTermsSchemaBase,
} from "@sdp/types/mainnet-access";
import { ORGANIZATION_STATUSES, ORGANIZATION_TIERS } from "@sdp/types/organizations";
import { ORGANIZATION_ROLES } from "@sdp/types/roles";
import { z } from "zod";
import { alertEmailPreferencesSchema as alertEmailPreferencesSchemaBase } from "@/routes/alert-email-preferences/schemas";
import {
  inviteSchema as inviteSchemaBase,
  updateMemberRoleSchema as updateMemberRoleSchemaBase,
} from "@/routes/members/schemas";
import { sendFeedbackSchema as sendFeedbackSchemaBase } from "@/routes/organization-feedback/schemas";
import { requestMainnetAccessSchema as requestMainnetAccessSchemaBase } from "@/routes/organization-mainnet-access/schemas";
import { acceptTermsSchema as acceptTermsSchemaBase } from "@/routes/organization-terms/schemas";
import {
  createOrganizationSchema as createOrganizationSchemaBase,
  updateOrgSchema as updateOrgSchemaBase,
} from "@/routes/organizations/schemas";
import {
  invitationIdSchema,
  isoDateTimeSchema,
  memberIdParamSchema,
  orgIdParamSchema,
  userIdSchema,
  withOpenApi,
} from "./base";

const organizationSettingsSchema = z
  .object({
    defaultEnvironment: z.enum(["sandbox", "production"]).optional().openapi({
      description: "Default environment for new resources.",
      example: "production",
    }),
    allowedIpAddresses: z
      .array(z.string())
      .optional()
      .openapi({
        description:
          "IPv4/IPv6 addresses and CIDR ranges the organization's API keys may be used from. It applies to every API-key request, intersected with each key's own `allowedIps`, and never to signed-in members. An empty or absent list places no restriction. Entries are stored in canonical form, so a range with host bits set is returned as the network it selects.",
        example: ["203.0.113.0/24"],
      }),
    legacyAllowedIpAddresses: z
      .unknown()
      .optional()
      .openapi({
        description:
          "Read-only. An allowlist recorded before this setting was enforced, retained for reference and never applied. Send it back as `allowedIpAddresses` to put it into effect, which validates it first.",
        example: ["203.0.113.0/24"],
      }),
    customRateLimits: z
      .object({
        requestsPerMinute: z.number().int().positive().optional().openapi({
          description: "Maximum requests allowed per minute.",
          example: 60,
        }),
        requestsPerDay: z.number().int().positive().optional().openapi({
          description: "Maximum requests allowed per day.",
          example: 10000,
        }),
      })
      .optional()
      .openapi({ description: "Custom rate limit overrides." }),
  })
  .strict()
  .openapi({ description: "Organization-level settings." });

export const organizationSchema = z
  .object({
    id: orgIdParamSchema,
    name: z.string().openapi({ description: "Organization name.", example: "Example Org" }),
    slug: z.string().openapi({ description: "URL-friendly slug.", example: "example-org" }),
    tier: z
      .enum(ORGANIZATION_TIERS)
      .openapi({ description: "Organization tier.", example: "enterprise" }),
    status: z
      .enum(ORGANIZATION_STATUSES)
      .openapi({ description: "Organization status.", example: "active" }),
    settings: organizationSettingsSchema
      .nullable()
      .openapi({ description: "Organization settings (nullable when unset)." }),
    createdAt: isoDateTimeSchema.openapi({
      description: "Creation timestamp.",
      example: "2025-01-01T00:00:00.000Z",
    }),
    updatedAt: isoDateTimeSchema.openapi({
      description: "Last update timestamp.",
      example: "2025-01-02T00:00:00.000Z",
    }),
  })
  .openapi({ description: "Organization record." });

export const userSchema = z
  .object({
    id: userIdSchema,
    email: z.string().email().openapi({ description: "User email.", example: "user@example.com" }),
    name: z.string().nullable().openapi({ description: "User name.", example: "Example User" }),
  })
  .openapi({ description: "User summary." });

const organizationMemberSchema = z
  .object({
    id: memberIdParamSchema,
    role: z
      .enum(ORGANIZATION_ROLES)
      .openapi({ description: "Organization member role.", example: "member" }),
    status: z
      .enum(["active", "suspended", "removed"])
      .openapi({ description: "Membership status.", example: "active" }),
    createdAt: isoDateTimeSchema.openapi({
      description: "Membership creation timestamp.",
      example: "2025-01-01T00:00:00.000Z",
    }),
    isSelf: z.boolean().optional().openapi({
      description:
        "Whether this membership belongs to the authenticated caller. Absent for API key callers, which have no user of their own.",
      example: false,
    }),
    user: userSchema.openapi({ description: "User associated with the membership." }),
  })
  .openapi({ description: "Organization member record." });

export const organizationTermsSchema = z
  .object({
    version: withOpenApi(organizationTermsSchemaBase.shape.version, {
      description: "The current SDP Terms of Use version.",
      example: "2026-12-22",
    }),
    acceptanceRequired: withOpenApi(organizationTermsSchemaBase.shape.acceptanceRequired, {
      description:
        "True until an admin accepts this version for the organization. The dashboard waits for it once the version is enforced; API requests don't.",
      example: false,
    }),
  })
  .openapi("OrganizationTerms", {
    description: "The organization's standing with the current SDP Terms of Use.",
  });

export const memberRoleSchema = z
  .object({
    memberId: memberIdParamSchema,
    userId: userIdSchema,
    organizationId: orgIdParamSchema,
    role: z.enum(ORGANIZATION_ROLES).openapi({
      description: "The Organization Role, held only by SDP and read on every request.",
      example: "member",
    }),
    terms: organizationTermsSchema,
  })
  .openapi({ description: "A membership in the authenticated organization and its role." });

export const acceptTermsRequestSchema = acceptTermsSchemaBase.openapi("AcceptTermsRequest", {
  description: "The SDP Terms of Use version the admin read and accepted for the organization.",
  example: { termsVersion: "2026-12-22", acceptTerms: true },
});

const ALERT_EMAIL_TOPICS_DESCRIPTION =
  "The alert email topics the caller turned off: `api_keys` (a key created, rotated or revoked), `custody_wallets` (a custody wallet created or removed) and `custody_policy` (a custody provider's policy refused a payment, a recurring collection or an Earn operation). Every other alert (membership, money movement, mainnet access, custody connections and the IP allowlist) is always sent to every admin.";

export const alertEmailPreferencesRequestSchema = alertEmailPreferencesSchemaBase
  .extend({
    mutedTopics: withOpenApi(alertEmailPreferencesSchemaBase.shape.mutedTopics, {
      description: `${ALERT_EMAIL_TOPICS_DESCRIPTION} A topic left out is sent; an empty list sends every alert.`,
      example: ["custody_wallets"],
    }),
  })
  .openapi({ description: "The caller's alert email preferences in this organization." });

export const alertEmailPreferencesSchema = z
  .object({
    mutedTopics: z.array(z.enum(ALERT_EMAIL_TOPICS)).openapi({
      description: ALERT_EMAIL_TOPICS_DESCRIPTION,
      example: ["custody_wallets"],
    }),
  })
  .openapi({ description: "The caller's alert email preferences in this organization." });

export const updateMemberRoleRequestSchema = updateMemberRoleSchemaBase
  .extend({
    role: withOpenApi(updateMemberRoleSchemaBase.shape.role, {
      description: "The member's new Organization Role.",
      example: "admin",
    }),
  })
  .openapi({ description: "Update member role request body." });

const invitationSchema = z
  .object({
    id: invitationIdSchema,
    email: z
      .string()
      .email()
      .openapi({ description: "Invitee email.", example: "dev@example.com" }),
    role: z
      .enum(ORGANIZATION_ROLES)
      .openapi({ description: "Role offered to the invitee.", example: "member" }),
    expiresAt: isoDateTimeSchema.openapi({
      description: "Invitation expiration timestamp.",
      example: "2025-02-01T00:00:00.000Z",
    }),
    clerkInvitationId: z.string().nullable().openapi({
      description:
        "The emailed invitation's id, or null when the address already belongs to the organization's sign-in account, typically from accepting an earlier invitation that then expired. No email is sent then; the invitation admits them at their next sign-in.",
      example: "orginv_2abc",
    }),
  })
  .openapi({ description: "Invitation summary." });

export const listMembersQuerySchema = z.object({
  page: z.coerce.number().int().positive().optional().openapi({
    description: "Page number (1-based).",
    example: 1,
  }),
  pageSize: z.coerce.number().int().positive().max(100).optional().openapi({
    description: "Records per page. Values above 100 are clamped to 100.",
    example: 25,
  }),
});

const pendingInvitationSchema = z
  .object({
    id: invitationIdSchema,
    email: z
      .string()
      .email()
      .openapi({ description: "Invitee email.", example: "dev@example.com" }),
    role: z
      .enum(ORGANIZATION_ROLES)
      .openapi({ description: "Role offered to the invitee.", example: "member" }),
    status: z.literal("pending").openapi({ description: "Invitation status.", example: "pending" }),
    createdAt: isoDateTimeSchema.openapi({
      description: "Invitation creation timestamp.",
      example: "2025-01-01T00:00:00.000Z",
    }),
    expiresAt: isoDateTimeSchema.openapi({
      description: "Invitation expiration timestamp.",
      example: "2025-02-01T00:00:00.000Z",
    }),
  })
  .openapi({
    description: "Pending invitation, returned only to callers holding `members.manage`.",
  });

const listMembersMetaSchema = z
  .object({
    total: z.number().int().nonnegative().openapi({
      description:
        "Size of the directory visible to this caller: active members plus any pending invitations they are permitted to see.",
      example: 42,
    }),
    page: z.number().int().positive().openapi({ description: "Current page.", example: 1 }),
    pageSize: z
      .number()
      .int()
      .positive()
      .openapi({ description: "Records per page (max 100).", example: 25 }),
    hasMore: z.boolean().openapi({ description: "Whether a further page exists.", example: true }),
    activeAdminCount: z.number().int().nonnegative().openapi({
      description:
        "Active administrators across the whole organization, not just this page, so the last-admin rule holds on any page.",
      example: 2,
    }),
  })
  .openapi({ description: "Pagination metadata for the member directory." });

export const listMembersResponseSchema = z
  .object({
    members: z.array(organizationMemberSchema).openapi({ description: "Organization members." }),
    invitations: z.array(pendingInvitationSchema).openapi({
      description:
        "Pending invitations, paged as a continuation of the member list. Always empty for callers without `members.manage`, since the acceptance link is a shareable credential.",
    }),
    meta: listMembersMetaSchema,
  })
  .openapi({ description: "List of organization members." });

export const inviteMemberResponseSchema = z
  .object({
    invitation: invitationSchema.openapi({ description: "Invitation details." }),
  })
  .openapi({ description: "Invitation details." });

export const createOrganizationRequestSchema = createOrganizationSchemaBase
  .extend({
    name: withOpenApi(createOrganizationSchemaBase.shape.name, {
      description: "The new organization's name.",
      example: "Example Org",
    }),
    organizationId: withOpenApi(createOrganizationSchemaBase.shape.organizationId, {
      description:
        "Reopens this organization, which the caller created, instead of creating one: from `details.organizationId` on the 409 that refuses a second organization. Refused with 404 once the caller no longer holds it.",
      example: "org_example",
    }),
  })
  .openapi({ description: "Create organization request body." });

export const createOrganizationResponseSchema = z
  .object({
    organization: organizationSchema,
    clerkOrganizationId: z.string().openapi({
      description: "The Clerk organization the dashboard makes active for the session.",
      example: "org_2example",
    }),
  })
  .openapi({ description: "The created organization." });

export const updateOrganizationRequestSchema = updateOrgSchemaBase
  .extend({
    name: withOpenApi(updateOrgSchemaBase.shape.name, {
      description: "Updated organization name.",
      example: "Example Org Updated",
    }),
    settings: withOpenApi(updateOrgSchemaBase.shape.settings, {
      description: "Organization settings to update.",
      example: {
        defaultEnvironment: "production",
        allowedIpAddresses: ["203.0.113.0/24"],
      },
    }),
  })
  .openapi({ description: "Update organization request body." });

export const inviteMemberRequestSchema = inviteSchemaBase
  .extend({
    email: withOpenApi(inviteSchemaBase.shape.email, {
      description: "Invitee email address.",
      example: "dev@example.com",
    }),
    role: withOpenApi(inviteSchemaBase.shape.role, {
      description: "Role assigned to the invited member.",
      example: "member",
    }),
  })
  .openapi({ description: "Invite member request body." });

export const requestMainnetAccessRequestSchema = requestMainnetAccessSchemaBase.openapi(
  "RequestMainnetAccessRequest",
  {
    description:
      "The organization's self-declared jurisdiction (its primary registered geography for business) and the SDP Terms and Conditions version the admin read and accepted. Optionally, the requester's contact at the Solana Foundation (`foundationContactEmail`, an `@solana.org` address, stored lowercased) and up to 150 characters on what the organization is building (`useCase`); omit either, or send null, when there is none. Both go to the reviewer with the request and grant nothing.",
    example: {
      countryCode: "US",
      termsVersion: "2026-10-placeholder",
      acceptTerms: true,
      foundationContactEmail: "jo.bd@solana.org",
      useCase: "Stablecoin payouts for freelancers in Southeast Asia",
    },
  }
);

export const mainnetAccessSchema = z
  .object({
    state: z.enum(MAINNET_ACCESS_STATES).openapi({
      description:
        "`approved` once an operator enables production for the organization; `pending` after a request; otherwise `not_requested`.",
    }),
    available: z.boolean().openapi({
      description:
        "Whether this deployment takes requests. While false, a request or resend is refused: with 403 when `sandboxOnly`, otherwise with 503.",
    }),
    sandboxOnly: z.boolean().openapi({
      description:
        "True on a deployment that admits no production project (the sandbox). Mainnet access is requested on the production deployment instead.",
    }),
    mainnetOnly: z.boolean().openapi({
      description:
        "True on a deployment that admits no sandbox project. Until `state` is `approved`, the organization can only read its organization, projects and members, and request mainnet access.",
    }),
    countryCode: z.enum(COUNTRY_CODES).nullable(),
    request: z
      .object({
        requestedAt: isoDateTimeSchema,
        requestedByUserId: userIdSchema,
        termsVersion: z.string().openapi({
          description:
            "The SDP Terms and Conditions version the requester accepted with the request.",
        }),
        notified: z.boolean().openapi({
          description: "False until the SDP alias received the request; `POST …/notify` sends it.",
        }),
      })
      .nullable(),
    contactEmail: z.string().nullable(),
  })
  .openapi("MainnetAccess", { description: "The organization's mainnet access request." });

export const sendFeedbackRequestSchema = sendFeedbackSchemaBase.openapi("SendFeedbackRequest", {
  description:
    "Feedback from the dashboard's Send feedback screen: what it is about, what the sender would change, the page they sent it from, and how many files they attached. The files and the session replay go to Sentry; `sentryEventId` names that Sentry feedback event.",
  example: {
    category: "idea",
    message: "I expected the payout to show the fee before I sent it.",
    pageUrl: "https://platform.solana.com/dashboard/proj_123/payments/pay",
    attachmentCount: 1,
    sentryEventId: "0123456789abcdef0123456789abcdef",
  },
});

export const sendFeedbackResultSchema = z
  .object({ sent: z.literal(true) })
  .openapi("SendFeedbackResult", { description: "The feedback reached the SDP team's inbox." });

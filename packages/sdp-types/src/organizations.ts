/**
 * Organization Types
 */

import type { CustodyProvider } from "./custody";
import type { EarnJurisdictionOverride } from "./organization-entitlements";
import type { OrganizationProviderOverrides } from "./provider-access";
import type { SdpPreviewableModule } from "./release-channels";
import type { OrganizationRole } from "./roles";
import { isStoredDeadlineReached } from "./timestamps";

/** The longest name an organization may take, at creation or rename; the API trims it first. */
export const ORGANIZATION_NAME_MAX_LENGTH = 100;

export const ORGANIZATION_TIERS = ["individual", "enterprise"] as const;
export type OrganizationTier = (typeof ORGANIZATION_TIERS)[number];

/**
 * `provisioning` is an organization SDP is still creating (ADR 0012): it holds
 * its creator's one-organization slot but may not authenticate until active.
 */
export const ORGANIZATION_STATUSES = ["provisioning", "active", "suspended", "deleted"] as const;
export type OrganizationStatus = (typeof ORGANIZATION_STATUSES)[number];

/** Incident operations cannot activate provisioning or deleted organizations. */
export const ORGANIZATION_CONTROL_SOURCE_STATUSES = {
  suspend: ["active", "suspended"],
  resume: ["suspended"],
} as const satisfies Record<string, readonly OrganizationStatus[]>;

/**
 * Organization statuses whose credentials may authenticate (HOO-1955). A
 * suspended or deleted organization is locked out of the API and dashboard
 * entirely; money its jobs already committed still finishes, and production
 * custody is BYOK, so funds stay reachable in the customer's own provider.
 */
export const ORGANIZATION_STATUSES_THAT_MAY_AUTHENTICATE = [
  "active",
] as const satisfies readonly OrganizationStatus[];

/** Takes the raw column: an unknown status may not authenticate. */
export function organizationStatusMayAuthenticate(status: string): boolean {
  return ORGANIZATION_STATUSES_THAT_MAY_AUTHENTICATE.some((allowed) => allowed === status);
}

/**
 * Organization statuses that may start new money movement (HOO-1955). A
 * suspended or deleted organization starts nothing; exits still run.
 */
export const ORGANIZATION_STATUSES_THAT_MAY_START_MONEY = [
  "active",
] as const satisfies readonly OrganizationStatus[];

/** Takes the raw column: an unknown status may not start money. */
export function organizationStatusMayStartMoney(status: string): boolean {
  return ORGANIZATION_STATUSES_THAT_MAY_START_MONEY.some((allowed) => allowed === status);
}

export const MEMBER_STATUSES = ["active", "suspended", "removed"] as const;
export type MemberStatus = (typeof MEMBER_STATUSES)[number];

export const MEMBER_STATUSES_THAT_MAY_MOVE_MONEY = [
  "active",
] as const satisfies readonly MemberStatus[];

/** Takes the raw column: an unknown membership status may not move money. */
export function memberStatusMayMoveMoney(status: string): boolean {
  return MEMBER_STATUSES_THAT_MAY_MOVE_MONEY.some((allowed) => allowed === status);
}

/**
 * Where restoring a creator's lost Clerk membership to one Clerk user stands
 * (ADR 0012), on `organization_members.clerk_membership_restoration_status`
 * beside the Clerk user it names. `claimed` is committed before Clerk is asked
 * to add the membership; `confirmed` once Clerk holds it. A Clerk user whose
 * restoration is confirmed is never restored again.
 */
export const CLERK_MEMBERSHIP_RESTORATION_STATUSES = ["claimed", "confirmed"] as const;
export type ClerkMembershipRestorationStatus =
  (typeof CLERK_MEMBERSHIP_RESTORATION_STATUSES)[number];

/**
 * The restoration statuses each may move to. A claim is confirmed by its own
 * Clerk user; `claimed` is entered again only by another Clerk user's claim.
 */
export const CLERK_MEMBERSHIP_RESTORATION_TRANSITIONS = {
  claimed: ["confirmed", "claimed"],
  confirmed: ["claimed"],
} as const satisfies Record<
  ClerkMembershipRestorationStatus,
  readonly ClerkMembershipRestorationStatus[]
>;

/** Takes the raw column. */
export function isClerkMembershipRestorationStatus(
  value: string
): value is ClerkMembershipRestorationStatus {
  return CLERK_MEMBERSHIP_RESTORATION_STATUSES.some((status) => status === value);
}

/**
 * `details.reason` on the 403 that refuses a credential of a suspended
 * organization (HOO-2009), from an API key or a dashboard session alike, so
 * neither blames the key nor tells a member they were never admitted. A
 * suspension lifts; a deleted organization's keys stay REVOKED_API_KEY.
 */
export const ORGANIZATION_SUSPENDED_REASON = "organization_suspended";

/**
 * The `reason` of the 403 a mainnet-only deployment (one that admits no sandbox project) gives an
 * organization without mainnet access, for every action but reading its own organization,
 * projects and members, and requesting mainnet access. The dashboard shows its lock screen on it.
 */
export const ORGANIZATION_NOT_ADMITTED_REASON = "organization_not_admitted";

export const INVITATION_STATUSES = ["pending", "accepted", "expired", "revoked", "failed"] as const;
export type InvitationStatus = (typeof INVITATION_STATUSES)[number];
/**
 * `details.reason` on the 401 that refuses a person whose newest invitation to
 * the organization expired, so the dashboard can tell them to ask for a new one
 * rather than that they were never invited.
 */
export const INVITATION_EXPIRED_REASON = "invitation_expired";
/**
 * `details.reason` on the 409 that refuses a person who already created an
 * organization they still belong to; `details.organizationName` and
 * `details.organizationId` name it, so the dashboard can offer to open it
 * (repeating the request with that `organizationId`).
 */
export const ORGANIZATION_ALREADY_CREATED_REASON = "organization_already_created";
/**
 * `details.reason` on the 400 that refuses an invite to an address the identity
 * provider does not let sign up, so the dashboard can say so.
 */
export const INVITEE_NOT_ALLOWED_REASON = "invitee_not_allowed";

/**
 * Whether an invitation no longer admits because it expired: marked expired,
 * or still pending past its expiry, which nothing has marked yet.
 *
 * @param invitation.status - The stored status.
 * @param invitation.expiresAt - The stored expiry, as an ISO timestamp.
 * @param now - The time to judge the expiry against.
 */
export function invitationHasExpired(
  invitation: { status: InvitationStatus; expiresAt: string },
  now: Date
): boolean {
  return (
    invitation.status === "expired" ||
    (invitation.status === "pending" &&
      isStoredDeadlineReached(invitation.expiresAt, now.getTime()))
  );
}

export interface Organization {
  id: string; // org_xxxxxxxxxxxx
  name: string;
  slug: string;
  tier: OrganizationTier;
  status: OrganizationStatus;
  settings: OrganizationSettings | null;
  createdAt: string;
  updatedAt: string;
}

export interface OrganizationSettings {
  defaultEnvironment?: "sandbox" | "production";
  allowedIpAddresses?: string[];
  /**
   * Pre-enforcement allowlist parked by migration 0055 — never applied, any
   * shape (predates validation). Re-apply by sending it as `allowedIpAddresses`.
   */
  legacyAllowedIpAddresses?: unknown;
  providerOverrides?: OrganizationProviderOverrides;
  /**
   * Set from Clerk org `private_metadata.sdp.enableProductionProject` by the
   * Clerk webhook sync. Without `true` the API refuses every production
   * project (API keys, dashboard selection, approval replays) and the project
   * list hides them.
   */
  enableProductionProject?: boolean;
  /**
   * Set from Clerk org `private_metadata.sdp.earnJurisdictionOverrides` by the
   * Clerk webhook sync: Earn routes admitted despite the declared jurisdiction.
   * See `earnJurisdictionOverrideSchema`.
   */
  earnJurisdictionOverrides?: EarnJurisdictionOverride[];
  /**
   * Set from Clerk org `private_metadata.sdp.earnApiJurisdictionExempt` by the
   * Clerk webhook sync: the organization's API keys skip the Earn jurisdiction
   * gate (sanctioned and undeclared jurisdictions still refuse).
   * See `organizationEntitlementsSchema`.
   */
  earnApiJurisdictionExempt?: true;
  /**
   * Set from Clerk org `private_metadata.sdp.testAutomationOrg` by the Clerk webhook sync:
   * SDP's own automation signs in to this organization, so nothing in it waits for a person.
   * See `organizationEntitlementsSchema`.
   */
  testAutomationOrg?: true;
  /**
   * Set from Clerk org `private_metadata.sdp.previewModules` by the Clerk webhook
   * sync: the `beta` modules a `stable` deployment serves this organization as a
   * private preview. The organization reads it in its own settings; no request writes it.
   * See `organizationEntitlementsSchema`.
   */
  previewModules?: SdpPreviewableModule[];
  /**
   * Clerk's `updated_at` for the organization snapshot the last Clerk sync
   * stored. A sync whose snapshot is older (read before a newer edit, but
   * committed after it) is refused, so it cannot restore a revoked entitlement.
   * Never returned in a response.
   */
  clerkSyncedAt?: number;
  customRateLimits?: {
    requestsPerMinute?: number;
    requestsPerDay?: number;
  };
}

const LEGACY_ORGANIZATION_TIER_ALIASES = {
  standard: "individual",
  starter: "individual",
  pro: "enterprise",
  growth: "enterprise",
} as const;

export function isOrganizationTier(value: string | null | undefined): value is OrganizationTier {
  return ORGANIZATION_TIERS.includes(value as OrganizationTier);
}

export function normalizeOrganizationTier(value: string | null | undefined): OrganizationTier {
  if (!value) {
    return "enterprise";
  }

  if (isOrganizationTier(value)) {
    return value;
  }

  const legacyTier =
    LEGACY_ORGANIZATION_TIER_ALIASES[value as keyof typeof LEGACY_ORGANIZATION_TIER_ALIASES];
  return legacyTier ?? "individual";
}

/**
 * An organization's onboarding progress. `custodyProviders` lists, in
 * `CUSTODY_PROVIDERS` order, every provider SDP provides as Managed custody or
 * with an active BYOK connection in the default sandbox project.
 */
export interface OrganizationOnboardingSetup {
  status: "not_started" | "in_progress" | "complete";
  currentStep: "custody" | "complete";
  custodyProviders: CustodyProvider[];
  completedAt: string | null;
  version: number;
  canManage: boolean;
}

export interface User {
  id: string; // usr_xxxxxxxxxxxx
  email: string;
  emailVerified: boolean;
  name: string | null;
  status: "active" | "suspended" | "deleted";
  createdAt: string;
}

export interface OrganizationMember {
  id: string;
  organizationId: string;
  userId: string;
  role: OrganizationRole;
  status: MemberStatus;
  createdAt: string;
}

export interface OrganizationMemberWithUser extends OrganizationMember {
  user: User;
}

export interface Invitation {
  id: string;
  organizationId: string;
  email: string;
  role: OrganizationRole;
  invitedBy: string;
  expiresAt: string;
  status: InvitationStatus;
  createdAt: string;
}

export interface InviteMemberRequest {
  email: string;
  role: OrganizationRole;
}

export interface AcceptInvitationRequest {
  token: string;
  name?: string;
}

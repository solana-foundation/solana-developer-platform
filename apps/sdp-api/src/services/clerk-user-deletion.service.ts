import type { OrganizationRole } from "@sdp/types/roles";
import type { Context } from "hono";
import { type DatabaseClient, type DatabaseExecutor, getDb } from "@/db/client";
import { type AuditLogEntry, AuditService } from "@/services/audit.service";
import { ClerkRequestError } from "@/services/clerk-error";
import { findClerkOrganizationId } from "@/services/clerk-organization-provisioning.service";
import { ClerkOrganizationsService } from "@/services/clerk-organizations.service";
import { ClerkUsersService } from "@/services/clerk-users.service";
import {
  mirrorClerkMembershipDeletion,
  organizationsReachingPerson,
  pseudonymizeDeletedPerson,
  recordDeletedClerkUser,
} from "@/services/organization-membership.service";
import type { Env } from "@/types/env";

type AppContext = Context<{ Bindings: Env }>;

/**
 * Whether Clerk lists any Clerk user linked to the person in the organization
 * now, read through the transaction holding the membership lock. One SDP person
 * can hold several Clerk users: a deleted account and the one they signed up
 * with again under the same verified email. A deletion naming the old one is
 * stale while the new one holds the membership.
 *
 * @param c - The request context.
 * @param params.clerkOrganizationId - The Clerk organization, or null when SDP maps none.
 * @param params.userId - The SDP person.
 * @param params.deletedClerkUserId - A Clerk user Clerk deleted and so lists nowhere, or null.
 * @returns The check, run with the open transaction.
 */
export function heldByAnyLinkedClerkUser(
  c: AppContext,
  params: {
    clerkOrganizationId: string | null;
    userId: string;
    deletedClerkUserId: string | null;
  }
): (tx: DatabaseExecutor) => Promise<boolean> {
  return async (tx) => {
    const { clerkOrganizationId } = params;
    if (clerkOrganizationId === null) {
      return false;
    }
    const identities = await tx
      .prepare(
        `SELECT provider_user_id
         FROM auth_user_identities
         WHERE provider = 'clerk' AND user_id = ?
         ORDER BY provider_user_id`
      )
      .bind(params.userId)
      .all<{ provider_user_id: string }>();
    const clerk = new ClerkOrganizationsService(c.env);
    const held = await Promise.all(
      identities.results
        .filter((identity) => identity.provider_user_id !== params.deletedClerkUserId)
        .map((identity) =>
          clerk.hasOrganizationMembership({
            organizationId: clerkOrganizationId,
            userId: identity.provider_user_id,
          })
        )
    );
    return held.some((isHeld) => isHeld);
  };
}

/**
 * Mirrors a Clerk membership deletion into SDP, in one audited transaction.
 *
 * @param c - The request context.
 * @param params.organizationId - The SDP organization.
 * @param params.userId - The SDP person Clerk no longer lists.
 * @param params.heldInClerk - Reads, through the open transaction, whether Clerk lists the person in the organization now.
 * @param params.keepInvitations - Leaves pending invitations alone (see mirrorClerkMembershipDeletion).
 */
export async function auditedMembershipDeletionMirror(
  c: AppContext,
  params: {
    organizationId: string;
    userId: string;
    heldInClerk: (tx: DatabaseExecutor) => Promise<boolean>;
    keepInvitations?: boolean;
  }
): Promise<void> {
  await new AuditService(getDb(c.env)).logWithin(c, async (tx) => {
    const mirrored = await mirrorClerkMembershipDeletion(tx, params);
    return { entry: membershipDeletionMirrorAuditEntry(params, mirrored), result: undefined };
  });
}

/**
 * The audit record of a mirrored Clerk deletion: the membership it ended, or
 * the invitations it revoked from someone never admitted.
 *
 * @param params.organizationId - The SDP organization.
 * @param params.userId - The SDP person.
 * @param mirrored - What the mirror changed.
 * @returns The record, or null when the mirror changed nothing.
 */
function membershipDeletionMirrorAuditEntry(
  params: { organizationId: string; userId: string },
  mirrored: {
    removedMemberId: string | null;
    removedRole: OrganizationRole | null;
    revokedInvitations: number;
  }
): AuditLogEntry | null {
  const metadata = {
    userId: params.userId,
    revokedInvitations: mirrored.revokedInvitations,
    source: "clerk",
  };
  if (mirrored.removedMemberId !== null) {
    return {
      action: "delete",
      resourceType: "member",
      resourceId: mirrored.removedMemberId,
      metadata: { ...metadata, previousRole: mirrored.removedRole },
      organizationId: params.organizationId,
    };
  }
  if (mirrored.revokedInvitations > 0) {
    return {
      action: "revoke",
      resourceType: "invitation",
      metadata,
      organizationId: params.organizationId,
    };
  }
  return null;
}

/**
 * Mirrors a deleted Clerk user into every organization they still reach,
 * through a membership or a pending invitation. A deleted Clerk user never
 * comes back, so Clerk lists none of their memberships, but the person may have
 * signed up again under a new Clerk user that holds one: that membership stays.
 * Then the person's email and name are pseudonymized, unless another Clerk user
 * is still linked to them (pseudonymizeDeletedPerson).
 *
 * @param c - The request context.
 * @param clerkUserId - The Clerk user Clerk deleted.
 * @param options.keepInvitations - Leaves pending invitations alone: set when the deletion is found late, at the sign-in of the person's new Clerk user, whose invitations are their own.
 * @returns Whether SDP had linked the Clerk user; false means nothing was stored.
 */
export async function mirrorDeletedClerkUser(
  c: AppContext,
  clerkUserId: string,
  options: { keepInvitations?: boolean } = {}
): Promise<boolean> {
  // Recorded first, under the Clerk user's lock, with the mapping read there:
  // a mapping written while this waited is still found and cleaned up, and
  // none can be written after (HOO-2303).
  const userId = await recordDeletedClerkUser(getDb(c.env), clerkUserId);
  if (userId === null) {
    return false;
  }
  for (const organizationId of await organizationsReachingPerson(getDb(c.env), userId)) {
    await auditedMembershipDeletionMirror(c, {
      organizationId,
      userId,
      keepInvitations: options.keepInvitations,
      heldInClerk: heldByAnyLinkedClerkUser(c, {
        clerkOrganizationId: await findClerkOrganizationId(getDb(c.env), organizationId),
        userId,
        deletedClerkUserId: clerkUserId,
      }),
    });
  }
  await pseudonymizeDeletedPerson(getDb(c.env), { userId, deletedClerkUserId: clerkUserId });
  return true;
}

/**
 * Before a Clerk user SDP has not linked yet is linked to the person who holds
 * its verified email, mirrors every earlier Clerk user of that person that Clerk no longer has. A
 * `user.deleted` webhook can be lost (an endpoint not subscribed, a delivery
 * that failed for good), and the new Clerk user would then inherit what the
 * deleted one left behind: memberships no Clerk user holds and an organization
 * slot. Only Clerk's 404 counts as deleted; any other failure is thrown, so a
 * sign-in never links past a deletion it could not check.
 *
 * @param c - The request context.
 * @param db - The database.
 * @param params.email - The new Clerk user's verified email, lowercased.
 * @param params.clerkUserId - The new Clerk user; once SDP links it, nothing is checked.
 * @returns The Clerk users mirrored as deleted.
 */
export async function mirrorMissedClerkUserDeletions(
  c: AppContext,
  db: DatabaseClient,
  params: { email: string; clerkUserId: string }
): Promise<string[]> {
  const earlier = await db
    .prepare(
      `SELECT aui.provider_user_id
         FROM auth_user_identities aui
         JOIN users u ON u.id = aui.user_id
        WHERE u.email = ? AND aui.provider = 'clerk' AND aui.provider_user_id <> ?
          AND NOT EXISTS (
                SELECT 1 FROM auth_user_identities linked
                 WHERE linked.provider = 'clerk' AND linked.provider_user_id = ?)
        ORDER BY aui.provider_user_id`
    )
    .bind(params.email, params.clerkUserId, params.clerkUserId)
    .all<{ provider_user_id: string }>();
  if (earlier.results.length === 0) {
    return [];
  }
  const clerk = new ClerkUsersService(c.env);
  const mirrored: string[] = [];
  for (const { provider_user_id: clerkUserId } of earlier.results) {
    if (await clerkUserExists(clerk, clerkUserId)) {
      continue;
    }
    // An invitation pending now may have been sent to this person after the old
    // Clerk user was deleted; the new Clerk user holds the same verified email,
    // so it is theirs to accept.
    if (await mirrorDeletedClerkUser(c, clerkUserId, { keepInvitations: true })) {
      mirrored.push(clerkUserId);
    }
  }
  return mirrored;
}

async function clerkUserExists(clerk: ClerkUsersService, clerkUserId: string): Promise<boolean> {
  try {
    await clerk.getUser(clerkUserId);
    return true;
  } catch (error) {
    if (error instanceof ClerkRequestError && error.clerkStatus === 404) {
      return false;
    }
    throw error;
  }
}

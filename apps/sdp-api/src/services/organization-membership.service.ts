import {
  INVITATION_EXPIRED_REASON,
  INVITATION_STATUSES,
  invitationHasExpired,
  MEMBER_STATUSES,
} from "@sdp/types/organizations";
import { normalizeOrganizationRole, type OrganizationRole } from "@sdp/types/roles";
import { z } from "zod";
import type { DatabaseClient, DatabaseExecutor } from "@/db/client";
import { wakePendingProposalRecoveryBestEffort } from "@/db/repositories/proposal-recovery.repository";
import {
  AppError,
  conflict,
  internalError,
  missingAction,
  notFound,
  unauthorized,
} from "@/lib/errors";

export type MembershipChange =
  | { kind: "set_role"; memberId: string; role: OrganizationRole }
  | { kind: "remove"; memberId: string }
  | { kind: "leave" };

const membershipTargetSchema = z.object({
  id: z.string(),
  user_id: z.string(),
  status: z.enum(MEMBER_STATUSES),
});

const lockedMemberSchema = z.object({
  id: z.string(),
  user_id: z.string(),
  role: z.string().transform(normalizeOrganizationRole),
  status: z.enum(MEMBER_STATUSES),
});

/**
 * Applies a role change, removal or leave to one membership, under the rules
 * every such change shares (ADR 0012): nobody changes their own role or
 * removes themselves, an admin cannot leave, and the organization always keeps
 * an active admin. Removal and leaving also revoke the person's pending
 * invitations and remove their project memberships. Removing a member already
 * removed changes nothing, so a retry can finish the removal's Clerk half.
 *
 * @param tx - An open transaction; the admin rows it locks are held until it ends.
 * @param params.organizationId - The caller's organization; the target must belong to it.
 * @param params.actorUserId - The caller, who is the target when leaving.
 * @param params.change - The change to apply.
 * @returns The target membership, its role before the change, and whether anything was written.
 */
export async function applyMembershipChange(
  tx: DatabaseExecutor,
  params: { organizationId: string; actorUserId: string; change: MembershipChange }
): Promise<{ memberId: string; userId: string; previousRole: OrganizationRole; changed: boolean }> {
  const { organizationId, actorUserId, change } = params;

  const targetRow =
    change.kind === "leave"
      ? await tx
          .prepare(
            "SELECT id, user_id, status FROM organization_members WHERE organization_id = ? AND user_id = ?"
          )
          .bind(organizationId, actorUserId)
          .first<Record<string, unknown>>()
      : await tx
          .prepare(
            "SELECT id, user_id, status FROM organization_members WHERE organization_id = ? AND id = ?"
          )
          .bind(organizationId, change.memberId)
          .first<Record<string, unknown>>();
  if (!targetRow) {
    throw notFound("Member");
  }
  const target = membershipTargetSchema.parse(targetRow);

  // Invitations lock before memberships, the order admission and organization
  // deletion take them. A pending invitation outliving a removal would readmit
  // the person at their next sign-in, so it is revoked in the same transaction.
  // A member already removed keeps any invitation raised since: retrying the
  // removal must not withdraw a later re-invite.
  if (change.kind !== "set_role" && target.status !== "removed") {
    await revokePendingInvitations(tx, organizationId, target.user_id);
  }

  // Locks the target, the caller and every active admin, in id order. Two
  // admins acting on each other serialize here, and the second decides against
  // the first's committed write rather than the state both read: whether the
  // organization keeps an admin, and whether the caller is still one.
  const locked = z.array(lockedMemberSchema).parse(
    (
      await tx
        .prepare(
          `SELECT id, user_id, role, status
             FROM organization_members
            WHERE organization_id = ?
              AND (id = ? OR user_id = ? OR (status = 'active' AND role = 'admin'))
            ORDER BY id
              FOR UPDATE`
        )
        .bind(organizationId, target.id, actorUserId)
        .all<Record<string, unknown>>()
    ).results
  );
  const member = locked.find((row) => row.id === target.id);
  if (!member) {
    throw notFound("Member");
  }
  // Removing a member already removed is a retry whose Clerk half failed: it
  // passes the caller's check below and then changes nothing.
  const retriedRemoval = change.kind === "remove" && member.status === "removed";
  if (member.status !== "active" && !retriedRemoval) {
    throw conflict("Member is not active");
  }

  // The caller's role was read when the request authenticated; a removal or
  // demotion committed since then ends their authority here, not a request later.
  if (change.kind !== "leave") {
    const actor = locked.find((row) => row.user_id === actorUserId);
    if (actor?.status !== "active" || actor.role !== "admin") {
      throw missingAction("members.manage");
    }
  }

  const isSelf = member.user_id === actorUserId;
  // The actor check above already leaves an active admin who is not the
  // target; the last-admin refusals below are kept as defense in depth.
  const otherActiveAdmins = locked.filter(
    (row) => row.id !== member.id && row.status === "active" && row.role === "admin"
  ).length;
  const result = { memberId: member.id, userId: member.user_id, previousRole: member.role };

  switch (change.kind) {
    case "set_role": {
      if (isSelf) {
        throw conflict("An admin cannot change their own role");
      }
      if (member.role === change.role) {
        return { ...result, changed: false };
      }
      if (member.role === "admin" && otherActiveAdmins === 0) {
        throw conflict("The last admin cannot be demoted");
      }
      await tx
        .prepare("UPDATE organization_members SET role = ? WHERE id = ?")
        .bind(change.role, member.id)
        .run();
      return { ...result, changed: true };
    }
    case "remove": {
      if (retriedRemoval) {
        return { ...result, changed: false };
      }
      if (isSelf) {
        throw conflict("You cannot remove yourself from the organization");
      }
      if (member.role === "admin" && otherActiveAdmins === 0) {
        throw conflict("The last admin cannot be removed");
      }
      await removeMembership(tx, organizationId, member);
      return { ...result, changed: true };
    }
    case "leave": {
      if (member.role === "admin") {
        throw conflict("An admin cannot leave the organization");
      }
      await removeMembership(tx, organizationId, member);
      return { ...result, changed: true };
    }
    default: {
      const exhaustive: never = change;
      throw new Error(`Unknown membership change: ${JSON.stringify(exhaustive)}`);
    }
  }
}

/**
 * Mirrors a membership Clerk no longer holds into SDP as a removal: an operator
 * deleted it in the Clerk Dashboard, or deleted the person's Clerk user
 * (ADR 0012). It only ever takes access away, and skips the actor and
 * last-admin rules because the operator already decided in Clerk. A membership
 * not yet removed ends with its project memberships, and the person's pending
 * invitations are revoked even when they were never admitted, so a deletion
 * before their first sign-in still keeps them out. A membership already removed
 * changes nothing: that is SDP's own removal coming back from Clerk, and an
 * invitation raised since must survive it. An active membership is removed
 * only if Clerk still lacks it once the row is locked: a re-admission that
 * committed after the caller's earlier Clerk read holds a new Clerk membership,
 * possibly under another Clerk user linked to the same person, and one that has
 * not committed waits behind the lock.
 *
 * @param tx - An open transaction.
 * @param params.organizationId - The organization.
 * @param params.userId - The person Clerk no longer lists.
 * @param params.heldInClerk - Reads, through the open transaction, whether Clerk lists the person in the organization now.
 * @param params.keepInvitations - Leaves pending invitations alone: the deletion is mirrored late, for a person signing in under a new Clerk user with the same verified email, and an invitation may have been sent to them since.
 * @returns The membership removed, or null when none was, and how many invitations were revoked.
 */
export async function mirrorClerkMembershipDeletion(
  tx: DatabaseExecutor,
  params: {
    organizationId: string;
    userId: string;
    heldInClerk: (tx: DatabaseExecutor) => Promise<boolean>;
    keepInvitations?: boolean;
  }
): Promise<{
  removedMemberId: string | null;
  removedRole: OrganizationRole | null;
  revokedInvitations: number;
}> {
  const { organizationId, userId } = params;

  const targetRow = await tx
    .prepare(
      "SELECT id, user_id, status FROM organization_members WHERE organization_id = ? AND user_id = ?"
    )
    .bind(organizationId, userId)
    .first<Record<string, unknown>>();
  const target = targetRow ? membershipTargetSchema.parse(targetRow) : null;
  if (target !== null && target.status === "removed") {
    return { removedMemberId: null, removedRole: null, revokedInvitations: 0 };
  }

  // Invitations lock before memberships, the order admission takes them. The
  // membership is read again once locked even when none existed: a sign-in
  // holding the invitation may have admitted the person in between.
  const revokedInvitations = params.keepInvitations
    ? 0
    : await revokePendingInvitations(tx, organizationId, userId);
  const lockedRow = await tx
    .prepare(
      "SELECT id, user_id, role, status FROM organization_members WHERE organization_id = ? AND user_id = ? FOR UPDATE"
    )
    .bind(organizationId, userId)
    .first<Record<string, unknown>>();
  if (!lockedRow) {
    return { removedMemberId: null, removedRole: null, revokedInvitations };
  }
  const member = lockedMemberSchema.parse(lockedRow);
  if (member.status === "removed" || (await params.heldInClerk(tx))) {
    return { removedMemberId: null, removedRole: null, revokedInvitations };
  }
  await removeMembership(tx, organizationId, member);
  return { removedMemberId: member.id, removedRole: member.role, revokedInvitations };
}

const pendingInvitationSchema = z.object({
  id: z.string(),
  role: z.string().transform(normalizeOrganizationRole),
  expires_at: z.string(),
});

/**
 * The newest pending invitation of an address to the organization, the one
 * sign-in admits from (ADR 0012). Every read that decides whether a person
 * without an active membership may proceed goes through this, so they cannot
 * disagree.
 *
 * @param db - The database or open transaction.
 * @param params.organizationId - The organization.
 * @param params.email - The address, in any letter case.
 * @returns The invitation, expired or not, or null when there is none.
 */
export async function findPendingInvitation(
  db: DatabaseExecutor,
  params: { organizationId: string; email: string }
): Promise<{ id: string; role: OrganizationRole; expiresAt: string } | null> {
  const row = await db
    .prepare(
      `SELECT id, role, expires_at
         FROM invitations
        WHERE organization_id = ? AND LOWER(email) = ? AND status = 'pending'
        ORDER BY sdp_parse_timestamp(created_at) DESC, id DESC
        LIMIT 1`
    )
    .bind(params.organizationId, params.email.toLowerCase())
    .first<Record<string, unknown>>();
  if (!row) {
    return null;
  }
  const invitation = pendingInvitationSchema.parse(row);
  return { id: invitation.id, role: invitation.role, expiresAt: invitation.expires_at };
}

/**
 * The refusal for a person whose invitation to the organization has expired.
 * It carries `details.reason` so the dashboard can say so, rather than that
 * they were never invited.
 */
export function invitationExpired(): AppError {
  return new AppError("UNAUTHORIZED", "Invitation to this organization has expired", {
    reason: INVITATION_EXPIRED_REASON,
  });
}

const newestInvitationSchema = z.object({
  status: z.enum(INVITATION_STATUSES),
  expires_at: z.string(),
});

/**
 * The refusal for a person with no active membership and no pending
 * invitation that admits them (ADR 0012). It is read from the newest
 * invitation of the address, so an expired one is reported on every attempt,
 * whether its row was marked expired by an earlier sign-in, by a re-invite, or
 * not at all yet. Older `created_at` values keep whole seconds only. Use
 * `expires_at` to break ties because invitations share the same TTL.
 *
 * @param db - The database or open transaction.
 * @param params.organizationId - The organization.
 * @param params.email - The address, in any letter case.
 * @returns The error to throw: expired, or no pending invitation.
 */
export async function uninvitedRefusal(
  db: DatabaseExecutor,
  params: { organizationId: string; email: string }
): Promise<AppError> {
  const row = await db
    .prepare(
      `SELECT status, expires_at
         FROM invitations
        WHERE organization_id = ? AND LOWER(email) = ?
        ORDER BY sdp_parse_timestamp(created_at) DESC, sdp_parse_timestamp(expires_at) DESC, id DESC
        LIMIT 1`
    )
    .bind(params.organizationId, params.email.toLowerCase())
    .first<Record<string, unknown>>();
  const newest = row ? newestInvitationSchema.parse(row) : null;
  const expired =
    newest !== null &&
    invitationHasExpired({ status: newest.status, expiresAt: newest.expires_at }, new Date());
  return expired ? invitationExpired() : unauthorized("No pending invitation to this organization");
}

/**
 * Revokes the person's pending invitations to the organization, matched on
 * every email SDP holds for them, since any of them could become the verified
 * email a later sign-in is admitted on.
 *
 * @param tx - The open transaction.
 * @param organizationId - The organization the invitations are for.
 * @param userId - The person being removed.
 * @returns How many invitations were revoked.
 */
async function revokePendingInvitations(
  tx: DatabaseExecutor,
  organizationId: string,
  userId: string
): Promise<number> {
  const emails = await personEmails(tx, userId);
  if (emails.length === 0) {
    return 0;
  }
  return tx
    .prepare(
      `UPDATE invitations SET status = 'revoked'
        WHERE organization_id = ? AND status = 'pending'
          AND LOWER(email) IN (${emails.map(() => "?").join(", ")})`
    )
    .bind(organizationId, ...emails)
    .run();
}

/**
 * Every organization a deleted Clerk user still reaches: one where their
 * membership is not removed, or one holding a pending invitation to any email
 * SDP has for them (someone deleted before their first sign-in).
 *
 * @param db - The database.
 * @param userId - The person.
 * @returns The organization ids.
 */
export async function organizationsReachingPerson(
  db: DatabaseExecutor,
  userId: string
): Promise<string[]> {
  const emails = await personEmails(db, userId);
  const invited =
    emails.length === 0
      ? ""
      : `UNION
         SELECT organization_id FROM invitations
          WHERE status = 'pending' AND LOWER(email) IN (${emails.map(() => "?").join(", ")})`;
  const rows = await db
    .prepare(
      `SELECT organization_id FROM organization_members WHERE user_id = ? AND status <> 'removed'
       ${invited}`
    )
    .bind(userId, ...emails)
    .all<{ organization_id: string }>();
  return rows.results.map((row) => row.organization_id);
}

/**
 * The provider a deleted Clerk user's identity row moves to, so live lookups
 * (`provider = 'clerk'`) no longer find it and only live identities hold off
 * pseudonymization. The lasting record that Clerk deleted the user is
 * `clerk_deleted_users` ({@link isDeletedClerkUser}).
 */
export const DELETED_CLERK_IDENTITY_PROVIDER = "clerk_deleted";

/**
 * Serializes, until the transaction ends, every write that maps or deletes
 * one Clerk user: the mapping a `user.created` or `user.updated` writes and
 * the tombstone `user.deleted` writes. Taken first in both, so a mapping
 * either commits before the deletion tombstones it, or reads the tombstone
 * and writes nothing.
 *
 * @param tx - The open transaction.
 * @param clerkUserId - The Clerk user.
 */
export async function lockClerkUser(tx: DatabaseExecutor, clerkUserId: string): Promise<void> {
  await tx.queryOne("SELECT pg_advisory_xact_lock(hashtext('sdp:clerk-user'), hashtext(?::text))", [
    clerkUserId,
  ]);
}

/**
 * Whether Clerk deleted this Clerk user: `clerk_deleted_users` holds it, linked
 * or not. Read it under {@link lockClerkUser} before writing a mapping.
 *
 * @param db - The database.
 * @param clerkUserId - The Clerk user an event names.
 */
export async function isDeletedClerkUser(
  db: DatabaseExecutor,
  clerkUserId: string
): Promise<boolean> {
  const tombstone = await db.queryOne<{ clerk_user_id: string }>(
    "SELECT clerk_user_id FROM clerk_deleted_users WHERE clerk_user_id = ?",
    [clerkUserId]
  );
  return tombstone !== null;
}

/**
 * Links a Clerk user SDP has not linked yet to the person its verified email
 * belongs to, creating the person when none has it, inside the caller's
 * transaction and {@link lockClerkUser} lock (HOO-2303). The person's row is
 * locked by email, as cleanup locks it: a cleanup that committed first no
 * longer matches the email, so a new person is created, and one that comes
 * after waits for this link and sees a live identity.
 *
 * @param tx - The open transaction, holding the Clerk user's lock.
 * @param params.clerkUserId - The Clerk user.
 * @param params.email - Its verified primary email, lowercased.
 * @param params.name - A name for a person created here.
 * @returns The SDP person.
 */
export async function linkClerkIdentityWithin(
  tx: DatabaseExecutor,
  params: { clerkUserId: string; email: string; name?: string | null }
): Promise<{ userId: string; email: string }> {
  const byEmail = () =>
    tx.queryOne<{ id: string; email: string }>(
      "SELECT id, email FROM users WHERE email = ? FOR UPDATE",
      [params.email]
    );
  let user = await byEmail();
  if (user === null) {
    await tx.execute(
      `INSERT INTO users (id, email, name, email_verified, status)
       VALUES (?, ?, ?, 1, 'active')
       ON CONFLICT (email) DO NOTHING`,
      [`usr_${crypto.randomUUID()}`, params.email, params.name ?? null]
    );
    user = await byEmail();
  }
  if (user === null) {
    throw internalError("Unable to resolve the person for a Clerk user");
  }
  await tx.execute(
    `INSERT INTO auth_user_identities (id, provider, provider_user_id, user_id, email)
     VALUES (?, 'clerk', ?, ?, ?)
     ON CONFLICT (provider, provider_user_id)
     DO UPDATE SET user_id = EXCLUDED.user_id, email = EXCLUDED.email, updated_at = sdp_iso_now()`,
    [`aui_${crypto.randomUUID()}`, params.clerkUserId, user.id, params.email]
  );
  return { userId: user.id, email: user.email };
}

/**
 * {@link linkClerkIdentityWithin} in its own transaction under the Clerk
 * user's lock, for sign-in: null when Clerk deleted the Clerk user, so a
 * sign-in that raced its deletion stores nothing.
 */
export async function linkClerkIdentity(
  db: DatabaseClient,
  params: { clerkUserId: string; email: string; name?: string | null }
): Promise<{ userId: string; email: string } | null> {
  return db.transaction(async (tx) => {
    await lockClerkUser(tx, params.clerkUserId);
    if (await isDeletedClerkUser(tx, params.clerkUserId)) return null;
    return linkClerkIdentityWithin(tx, params);
  });
}

/** Records that Clerk deleted the Clerk user, inside the caller's transaction and lock. */
async function insertDeletedClerkUser(tx: DatabaseExecutor, clerkUserId: string): Promise<void> {
  await tx.execute(
    "INSERT INTO clerk_deleted_users (clerk_user_id) VALUES (?) ON CONFLICT (clerk_user_id) DO NOTHING",
    [clerkUserId]
  );
}

/**
 * Records that Clerk deleted the Clerk user, first and under its lock
 * (HOO-2303), and reads the person it is linked to there. Once this commits,
 * no mapping for the Clerk user can be written, and a mapping that committed
 * before it is the one returned, so a deletion never misses a person linked
 * while it waited. A Clerk user SDP never linked returns null: nothing of
 * theirs is stored, and a late or retried `user.created` stores nothing.
 *
 * @param db - The database.
 * @param clerkUserId - The Clerk user Clerk deleted.
 * @returns The SDP person the Clerk user is linked to, or null.
 */
export async function recordDeletedClerkUser(
  db: DatabaseClient,
  clerkUserId: string
): Promise<string | null> {
  return db.transaction(async (tx) => {
    await lockClerkUser(tx, clerkUserId);
    await insertDeletedClerkUser(tx, clerkUserId);
    const identity = await tx.queryOne<{ user_id: string }>(
      "SELECT user_id FROM auth_user_identities WHERE provider = 'clerk' AND provider_user_id = ?",
      [clerkUserId]
    );
    return identity?.user_id ?? null;
  });
}

/**
 * Tombstones a deleted Clerk user's identity and, once no live Clerk user is
 * linked to the person, removes the details SDP no longer needs (SDP-001 SA-7,
 * HOO-2303), all in one transaction: the email and name on `users`, the email
 * on every identity they held, and the email on every invitation that is no
 * longer pending sent to any of those addresses. The `users` row keeps its id
 * under a pseudonym, so the audit log and the rows the person created still
 * read as one person. Someone who signed up again keeps their email, which
 * their new Clerk user signs in with; a tombstoned identity keeps its own
 * email until then, so the last deletion still finds invitations sent to it.
 *
 * Run it after the person's memberships and pending invitations are mirrored:
 * those read the emails this clears.
 *
 * @param db - The database.
 * @param params.userId - The person.
 * @param params.deletedClerkUserId - The Clerk user Clerk deleted.
 * @returns Whether the person was pseudonymized.
 */
export async function pseudonymizeDeletedPerson(
  db: DatabaseClient,
  params: { userId: string; deletedClerkUserId: string }
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await lockClerkUser(tx, params.deletedClerkUserId);
    await insertDeletedClerkUser(tx, params.deletedClerkUserId);
    const locked = await tx.queryOne<{ id: string }>(
      "SELECT id FROM users WHERE id = ? FOR UPDATE",
      [params.userId]
    );
    if (!locked) return false;
    await tx.execute(
      `UPDATE auth_user_identities SET provider = ?, updated_at = sdp_iso_now()
        WHERE provider = 'clerk' AND provider_user_id = ? AND user_id = ?`,
      [DELETED_CLERK_IDENTITY_PROVIDER, params.deletedClerkUserId, params.userId]
    );
    const live = await tx.queryOne<{ count: number }>(
      `SELECT count(*)::int AS count FROM auth_user_identities
        WHERE user_id = ? AND provider <> ?`,
      [params.userId, DELETED_CLERK_IDENTITY_PROVIDER]
    );
    if (live === null) {
      throw internalError("Counting a person's live identities returned no row");
    }
    if (live.count > 0) return false;
    const emails = await personEmails(tx, params.userId);
    const pseudonym = `deleted+${params.userId}@users.invalid`;
    if (emails.length > 0) {
      await tx.execute(
        `UPDATE invitations SET email = ?
          WHERE status <> 'pending' AND LOWER(email) IN (${emails.map(() => "?").join(", ")})`,
        [pseudonym, ...emails]
      );
    }
    await tx.execute(
      "UPDATE auth_user_identities SET email = NULL, updated_at = sdp_iso_now() WHERE user_id = ?",
      [params.userId]
    );
    await tx.execute("UPDATE users SET email = ?, name = NULL, status = 'deleted' WHERE id = ?", [
      pseudonym,
      params.userId,
    ]);
    return true;
  });
}

/**
 * Every email SDP holds for the person, lowercased, since any of them could
 * become the verified email a later sign-in is admitted on.
 *
 * @param db - The database or open transaction.
 * @param userId - The person.
 * @returns The distinct addresses.
 */
async function personEmails(db: DatabaseExecutor, userId: string): Promise<string[]> {
  const emailRows = await db
    .prepare(
      `SELECT email FROM users WHERE id = ?
       UNION
       SELECT email FROM auth_user_identities WHERE user_id = ? AND email IS NOT NULL`
    )
    .bind(userId, userId)
    .all<{ email: string | null }>();
  return [
    ...new Set(
      emailRows.results
        .map((row) => row.email?.trim().toLowerCase())
        .filter((email): email is string => Boolean(email))
    ),
  ];
}

/**
 * Ends the membership and the person's memberships of the organization's projects.
 * Project memberships end only with the organization membership and carry no
 * history of their own (the membership row and the audit log hold it), so they
 * are deleted rather than archived.
 *
 * @param tx - The open transaction.
 * @param organizationId - The organization.
 * @param member - The locked, active membership row.
 */
async function removeMembership(
  tx: DatabaseExecutor,
  organizationId: string,
  member: { id: string; user_id: string }
): Promise<void> {
  await tx
    .prepare("UPDATE organization_members SET status = 'removed' WHERE id = ?")
    .bind(member.id)
    .run();
  await tx
    .prepare(
      `DELETE FROM project_members pm
        USING projects p
        WHERE p.id = pm.project_id AND p.organization_id = ? AND pm.user_id = ?`
    )
    .bind(organizationId, member.user_id)
    .run();
  await wakePendingProposalRecoveryBestEffort(tx, {
    organizationId,
    principal: { kind: "member", userId: member.user_id },
    now: new Date().toISOString(),
  });
}

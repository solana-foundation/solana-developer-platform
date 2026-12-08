import type {
  DeletedObjectJSON,
  OrganizationJSON,
  OrganizationMembershipJSON,
  UserJSON,
} from "@clerk/backend";
import { verifyWebhook, type WebhookEvent } from "@clerk/backend/webhooks";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { OrganizationRole } from "@sdp/types/roles";
import type { Context } from "hono";
import { type DatabaseExecutor, getDb } from "@/db/client";
import { createPostgresRampWebhookEventsRepository } from "@/db/repositories/ramp-webhook-event.repository";
import { AppError, badRequest, notFound } from "@/lib/errors";
import { productionProjectsAllowed } from "@/lib/production-entitlement";
import { success } from "@/lib/response";
import { getLogger } from "@/runtime/logger";
import { describeError } from "@/runtime/money-path-events";
import { type AuditLogEntry, AuditService } from "@/services/audit.service";
import {
  findClerkOrganizationId,
  findClerkOrganizationMapping,
  syncClerkOrganization,
} from "@/services/clerk-organization-provisioning.service";
import { ClerkOrganizationsService } from "@/services/clerk-organizations.service";
import { verifiedPrimaryEmailFromClerkUser } from "@/services/clerk-users.service";
import { applyStoredRampWebhookEvent } from "@/services/jobs/replay-ramp-webhook-events";
import { retireOrganizationSecrets } from "@/services/jobs/retire-deleted-organization-secrets";
import {
  isDeletedClerkUser,
  linkClerkIdentityWithin,
  lockClerkUser,
  mirrorClerkMembershipDeletion,
  organizationsReachingPerson,
  pseudonymizeDeletedPerson,
  recordDeletedClerkUser,
} from "@/services/organization-membership.service";
import type { WebhookProcessor } from "@/services/ramps/webhooks/processor";
import {
  parseRampWebhookProvider,
  RAMP_PROVIDER_WEBHOOK_PROCESSOR,
} from "@/services/ramps/webhooks/registry";
import type { Env } from "@/types/env";

type AppContext = Context<{ Bindings: Env }>;

async function findOrganizationMapping(c: AppContext, clerkOrgId: string) {
  const mapping = await findClerkOrganizationMapping(getDb(c.env), clerkOrgId);
  return mapping ? { organization_id: mapping.organizationId, slug: mapping.slug } : null;
}

async function syncOrganization(c: AppContext, data: OrganizationJSON) {
  const mapping = await findClerkOrganizationMapping(getDb(c.env), data.id);
  if (!mapping) {
    logIgnoredClerkEvent(c, "organization", data.id);
    return;
  }
  // Entitlements ride in Clerk's private metadata, and events can arrive out
  // of order: syncing the payload could re-grant what a later edit removed,
  // so the organization is read as Clerk holds it now.
  const current = await new ClerkOrganizationsService(c.env).getOrganization(data.id);
  if (!current) {
    logIgnoredClerkEvent(c, "organization", data.id);
    return;
  }
  // Audited with the sync, so a mainnet entitlement change commits with its record, and the
  // record is what emails the organization's admins (HOO-2299).
  await new AuditService(getDb(c.env)).logWithin(c, async (tx) => {
    const synced = await syncClerkOrganization({
      db: tx,
      organization: current,
      productionProjectsAllowed: productionProjectsAllowed(c.env),
    });
    if (!synced) return { entry: null, result: undefined };
    // A preview change is recorded on its own entry, or beside a mainnet change in the same one,
    // so every grant and revocation of a private preview has an audit record (ADR 0005).
    const previewChange = synced.previewModulesChange
      ? {
          previewModules: synced.previewModulesChange.to,
          previousPreviewModules: synced.previewModulesChange.from,
        }
      : null;
    const event = entitlementAuditEvent(entitlementChangeOf(synced));
    return {
      entry: event
        ? {
            action: "update",
            resourceType: "organization",
            resourceId: synced.organizationId,
            organizationId: synced.organizationId,
            metadata: { ...event, ...previewChange, source: "clerk" },
          }
        : null,
      result: undefined,
    };
  });
}

/** What a Clerk sync changed, for its audit entry: the mainnet entitlement wins the event name. */
type EntitlementChange =
  | { kind: "production"; enabled: boolean }
  | { kind: "preview" }
  | { kind: "none" };

function entitlementChangeOf(
  synced: Pick<
    NonNullable<Awaited<ReturnType<typeof syncClerkOrganization>>>,
    "productionEntitlementChangedTo" | "previewModulesChange"
  >
): EntitlementChange {
  if (synced.productionEntitlementChangedTo !== null) {
    return { kind: "production", enabled: synced.productionEntitlementChangedTo };
  }
  if (synced.previewModulesChange !== null) return { kind: "preview" };
  return { kind: "none" };
}

function entitlementAuditEvent(
  change: EntitlementChange
): { event: string; enabled?: boolean } | null {
  switch (change.kind) {
    case "production":
      return { event: "production_entitlement_changed", enabled: change.enabled };
    case "preview":
      return { event: "preview_modules_changed" };
    case "none":
      return null;
    default: {
      const exhaustive: never = change;
      throw new Error(`Unknown entitlement change: ${JSON.stringify(exhaustive)}`);
    }
  }
}

/**
 * Logs a Clerk event SDP does not act on. SDP owns organizations and their
 * memberships (ADR 0012): Clerk's events never grant or change them, and SDP's
 * own writes to Clerk come back as these same events.
 *
 * @param c - The request context.
 * @param resource - What the event is about.
 * @param clerkId - The Clerk id it names.
 */
function logIgnoredClerkEvent(
  c: AppContext,
  resource: "organization" | "user" | "organization_membership",
  clerkId: string | undefined
) {
  getLogger().info(
    { requestId: c.get("requestId"), resource, clerkId },
    "webhooks: ignored a Clerk event SDP does not act on"
  );
}

async function deleteOrganization(c: AppContext, data: DeletedObjectJSON) {
  if (!data.id) {
    return;
  }

  const mapping = await findOrganizationMapping(c, data.id);
  if (!mapping) {
    return;
  }

  const db = getDb(c.env);

  await db.batch([
    db
      .prepare(
        `UPDATE organizations
         SET status = 'deleted', deleted_at = COALESCE(deleted_at, sdp_iso_now()),
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(mapping.organization_id),
    // A pending invitation is a way back in: accepting one re-activates a
    // removed membership in this organization. Invitations lock before
    // memberships, the same order sign-in admission takes them, so a
    // concurrent admission cannot deadlock the deletion.
    db
      .prepare(
        "UPDATE invitations SET status = 'revoked' WHERE organization_id = ? AND status = 'pending'"
      )
      .bind(mapping.organization_id),
    db
      .prepare("UPDATE organization_members SET status = 'removed' WHERE organization_id = ?")
      .bind(mapping.organization_id),
    db
      .prepare(
        `UPDATE api_keys
         SET status = 'revoked', revoked_at = datetime('now')
         WHERE organization_id = ? AND status = 'active'`
      )
      .bind(mapping.organization_id),
  ]);

  // The organization's Credentials and other ciphertext move to their terminal
  // states now; the `retire-deleted-organization-secrets` sweep retries whatever this leaves, so a
  // failure here never fails the delivery.
  try {
    await retireOrganizationSecrets(c.env, mapping.organization_id);
  } catch (error) {
    getLogger().warn(
      {
        requestId: c.get("requestId"),
        organizationId: mapping.organization_id,
        ...describeError(error),
      },
      "webhooks: deleted organization secret retirement deferred to the sweep"
    );
  }
}

/**
 * The SDP person a Clerk user id is linked to.
 *
 * @param c - The request context.
 * @param clerkUserId - The Clerk user id.
 * @returns The SDP user id, or null when SDP has never linked the Clerk user.
 */
async function findClerkUserMapping(c: AppContext, clerkUserId: string): Promise<string | null> {
  const identity = await getDb(c.env)
    .prepare(
      `SELECT user_id
       FROM auth_user_identities
       WHERE provider = 'clerk' AND provider_user_id = ?`
    )
    .bind(clerkUserId)
    .first<{ user_id: string }>();
  return identity ? identity.user_id : null;
}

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
function heldByAnyLinkedClerkUser(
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
 */
async function auditedMembershipDeletionMirror(
  c: AppContext,
  params: {
    organizationId: string;
    userId: string;
    heldInClerk: (tx: DatabaseExecutor) => Promise<boolean>;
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
 * Mirrors a membership an operator deleted in the Clerk Dashboard. Deletions
 * arrive late and out of order, and SDP's own removals come back as these same
 * events, so only a membership Clerk still lacks when read now is mirrored.
 * Clerk is read again under the membership lock, for every Clerk user linked to
 * the person, before an active membership is removed, so a re-admission between
 * this read and the removal survives, under the same Clerk user or a new one.
 *
 * @param c - The request context.
 * @param data - The deleted Clerk membership.
 */
async function mirrorMembershipDeletion(c: AppContext, data: OrganizationMembershipJSON) {
  const clerkOrganizationId = data.organization.id;
  const clerkUserId = data.public_user_data.user_id;
  const mapping = await findOrganizationMapping(c, clerkOrganizationId);
  if (!mapping) {
    logIgnoredClerkEvent(c, "organization_membership", data.id);
    return;
  }
  const stillMember = await new ClerkOrganizationsService(c.env).hasOrganizationMembership({
    organizationId: clerkOrganizationId,
    userId: clerkUserId,
  });
  const userId = stillMember ? null : await findClerkUserMapping(c, clerkUserId);
  if (userId === null) {
    logIgnoredClerkEvent(c, "organization_membership", data.id);
    return;
  }
  await auditedMembershipDeletionMirror(c, {
    organizationId: mapping.organization_id,
    userId,
    heldInClerk: heldByAnyLinkedClerkUser(c, {
      clerkOrganizationId,
      userId,
      deletedClerkUserId: null,
    }),
  });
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
 * @param data - The deleted Clerk user.
 */
async function mirrorUserDeletion(c: AppContext, data: DeletedObjectJSON) {
  if (!data.id) {
    throw badRequest("user.deleted event names no user");
  }
  // Recorded first, under the Clerk user's lock, with the mapping read there:
  // a mapping written while this waited is still found and cleaned up, and
  // none can be written after (HOO-2303).
  const userId = await recordDeletedClerkUser(getDb(c.env), data.id);
  if (userId === null) {
    logIgnoredClerkEvent(c, "user", data.id);
    return;
  }
  for (const organizationId of await organizationsReachingPerson(getDb(c.env), userId)) {
    await auditedMembershipDeletionMirror(c, {
      organizationId,
      userId,
      heldInClerk: heldByAnyLinkedClerkUser(c, {
        clerkOrganizationId: await findClerkOrganizationId(getDb(c.env), organizationId),
        userId,
        deletedClerkUserId: data.id,
      }),
    });
  }
  await pseudonymizeDeletedPerson(getDb(c.env), { userId, deletedClerkUserId: data.id });
}

async function ensureUserMapping(
  c: AppContext,
  user: { id: string; email: string; name?: string | null }
): Promise<string | null> {
  return getDb(c.env).transaction(async (tx) => {
    // Under the Clerk user's lock, so a deletion that commits meanwhile is
    // seen here: a late event for a Clerk user Clerk already deleted would
    // restore, or recreate, the details its deletion removed (HOO-2303).
    await lockClerkUser(tx, user.id);
    if (await isDeletedClerkUser(tx, user.id)) {
      logIgnoredClerkEvent(c, "user", user.id);
      return null;
    }
    const email = user.email.toLowerCase();
    const existing = await tx
      .prepare(
        `SELECT aui.user_id, u.email
         FROM auth_user_identities aui
         JOIN users u ON u.id = aui.user_id
         WHERE aui.provider = 'clerk' AND aui.provider_user_id = ?`
      )
      .bind(user.id)
      .first<{ user_id: string; email: string }>();

    if (existing?.user_id) {
      const updates = ["status = 'active'"];
      const params: (string | null)[] = [];
      let identityEmail = existing.email;

      const owner = await tx
        .prepare("SELECT id FROM users WHERE email = ?")
        .bind(email)
        .first<{ id: string }>();

      if (!owner || owner.id === existing.user_id) {
        updates.push("email = ?");
        params.push(email);
        identityEmail = email;
      }

      if (user.name) {
        updates.push("name = ?");
        params.push(user.name);
      }

      params.push(existing.user_id);
      await tx
        .prepare(`UPDATE users SET ${updates.join(", ")} WHERE id = ?`)
        .bind(...params)
        .run();
      await tx
        .prepare(
          `UPDATE auth_user_identities
           SET email = ?, updated_at = datetime('now')
           WHERE provider = 'clerk' AND provider_user_id = ?`
        )
        .bind(identityEmail, user.id)
        .run();

      return existing.user_id;
    }

    return (await linkClerkIdentityWithin(tx, { clerkUserId: user.id, email, name: user.name }))
      .userId;
  });
}

async function syncUser(c: AppContext, data: UserJSON) {
  const email = verifiedPrimaryEmailFromClerkUser(data);
  if (!email) {
    return;
  }
  const fullName = [data.first_name, data.last_name].filter(Boolean).join(" ").trim();
  await ensureUserMapping(c, {
    id: data.id,
    email,
    name: fullName || data.username,
  });
}

export const handleRampProviderWebhook = async (c: AppContext, environment: SdpEnvironment) => {
  // A deployment that admits no production project takes no production delivery.
  if (environment === "production" && !productionProjectsAllowed(c.env)) {
    throw notFound("Webhook endpoint");
  }
  const provider = parseRampWebhookProvider(c.req.param("provider"));
  const rawBody = await c.req.raw.text();
  const processor: WebhookProcessor<unknown> = RAMP_PROVIDER_WEBHOOK_PROCESSOR[provider];

  await processor.verify({
    env: c.env as unknown as Record<string, string | undefined>,
    environment,
    headers: c.req.raw.headers,
    rawBody,
    requestUrl: c.req.url,
  });
  const { row: stored, inserted } = await createPostgresRampWebhookEventsRepository(
    getDb(c.env)
  ).insertVerifiedEvent({
    provider: processor.provider,
    environment,
    rawBody,
    providerEventId: processor.eventId(rawBody),
  });

  // Ack immediately and apply in the background: a slow settlement write must
  // not delay the 2xx. The apply discharges the stored row on success and
  // records the failure on it otherwise, leaving replay to retry.
  // The apply records its own failures on the row; this catch is only for the
  // recording itself failing (the DB going away mid-pass). The row is still
  // pending then, so the replay job picks it up — log and move on.
  if (inserted)
    c.executionCtx.waitUntil(
      applyStoredRampWebhookEvent(c.env, stored, stored.attempts + 1).catch((error) =>
        getLogger().error(
          {
            provider: processor.provider,
            webhook_event_id: stored.id,
            error: error instanceof Error ? error.message : String(error),
          },
          "[ramp webhook] background apply failed to record its outcome"
        )
      )
    );

  return success(c, {
    received: true,
    provider: processor.provider,
    environment,
  });
};

export const handleClerkWebhook = async (c: AppContext) => {
  // Anyone can post here, so neither refusal says more than its status: the
  // configuration gap and the verifier's reason go to the log only.
  const secret = c.env.CLERK_WEBHOOK_SECRET;
  if (!secret) {
    getLogger().error(
      { requestId: c.get("requestId") },
      "webhooks: CLERK_WEBHOOK_SECRET is not configured"
    );
    throw new AppError("INTERNAL_ERROR");
  }

  let event: WebhookEvent;
  try {
    event = await verifyWebhook(c.req.raw, { signingSecret: secret });
  } catch (err) {
    getLogger().warn(
      {
        requestId: c.get("requestId"),
        cause: err instanceof Error ? err.message : String(err),
      },
      "webhooks: refused a Clerk webhook with an invalid signature"
    );
    throw new AppError("UNAUTHORIZED", "Invalid webhook signature");
  }

  switch (event.type) {
    case "organization.created":
    case "organization.updated":
      await syncOrganization(c, event.data);
      break;
    case "organization.deleted":
      await deleteOrganization(c, event.data);
      break;
    case "user.created":
    case "user.updated":
      await syncUser(c, event.data);
      break;
    case "user.deleted":
      await mirrorUserDeletion(c, event.data);
      break;
    case "organizationMembership.created":
    case "organizationMembership.updated":
      logIgnoredClerkEvent(c, "organization_membership", event.data.id);
      break;
    case "organizationMembership.deleted":
      await mirrorMembershipDeletion(c, event.data);
      break;
    default:
      break;
  }

  return success(c, { received: true });
};

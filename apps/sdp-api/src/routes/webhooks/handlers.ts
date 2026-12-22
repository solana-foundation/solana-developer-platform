import type {
  DeletedObjectJSON,
  OrganizationJSON,
  OrganizationMembershipJSON,
  UserJSON,
} from "@clerk/backend";
import { verifyWebhook, type WebhookEvent } from "@clerk/backend/webhooks";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { Context } from "hono";
import { getDb } from "@/db/client";
import { createPostgresRampWebhookEventsRepository } from "@/db/repositories/ramp-webhook-event.repository";
import { AppError, badRequest, notFound } from "@/lib/errors";
import { productionProjectsAllowed } from "@/lib/production-entitlement";
import { success } from "@/lib/response";
import { getLogger } from "@/runtime/logger";
import { AuditService } from "@/services/audit.service";
import { mirrorDeletedClerkOrganization } from "@/services/clerk-organization-deletion.service";
import {
  findClerkOrganizationMapping,
  syncClerkOrganization,
} from "@/services/clerk-organization-provisioning.service";
import { ClerkOrganizationsService } from "@/services/clerk-organizations.service";
import {
  auditedMembershipDeletionMirror,
  heldByAnyLinkedClerkUser,
  mirrorDeletedClerkUser,
  mirrorMissedClerkUserDeletions,
} from "@/services/clerk-user-deletion.service";
import { verifiedPrimaryEmailFromClerkUser } from "@/services/clerk-users.service";
import { applyStoredRampWebhookEvent } from "@/services/jobs/replay-ramp-webhook-events";
import {
  isDeletedClerkUser,
  linkClerkIdentityWithin,
  lockClerkUser,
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
    // Likewise the Earn API jurisdiction exemption: every grant and revocation is on record.
    const earnApiExemptionChange =
      synced.earnApiJurisdictionExemptChangedTo === null
        ? null
        : { earnApiJurisdictionExempt: synced.earnApiJurisdictionExemptChangedTo };
    // And the Terms of Use exemption.
    const termsExemptionChange =
      synced.termsAcceptanceExemptChangedTo === null
        ? null
        : { termsAcceptanceExempt: synced.termsAcceptanceExemptChangedTo };
    const event = entitlementAuditEvent(entitlementChangeOf(synced));
    return {
      entry: event
        ? {
            action: "update",
            resourceType: "organization",
            resourceId: synced.organizationId,
            organizationId: synced.organizationId,
            metadata: {
              ...event,
              ...previewChange,
              ...earnApiExemptionChange,
              ...termsExemptionChange,
              source: "clerk",
            },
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
  | { kind: "earn_api_exemption"; enabled: boolean }
  | { kind: "terms_exemption"; enabled: boolean }
  | { kind: "none" };

function entitlementChangeOf(
  synced: Pick<
    NonNullable<Awaited<ReturnType<typeof syncClerkOrganization>>>,
    | "productionEntitlementChangedTo"
    | "previewModulesChange"
    | "earnApiJurisdictionExemptChangedTo"
    | "termsAcceptanceExemptChangedTo"
  >
): EntitlementChange {
  if (synced.productionEntitlementChangedTo !== null) {
    return { kind: "production", enabled: synced.productionEntitlementChangedTo };
  }
  if (synced.previewModulesChange !== null) return { kind: "preview" };
  if (synced.earnApiJurisdictionExemptChangedTo !== null) {
    return { kind: "earn_api_exemption", enabled: synced.earnApiJurisdictionExemptChangedTo };
  }
  if (synced.termsAcceptanceExemptChangedTo !== null) {
    return { kind: "terms_exemption", enabled: synced.termsAcceptanceExemptChangedTo };
  }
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
    case "earn_api_exemption":
      return { event: "earn_api_jurisdiction_exemption_changed", enabled: change.enabled };
    case "terms_exemption":
      return { event: "terms_acceptance_exemption_changed", enabled: change.enabled };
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
  await mirrorDeletedClerkOrganization(c, mapping.organization_id);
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
 * Mirrors a deleted Clerk user (mirrorDeletedClerkUser); one SDP never linked
 * is logged and ignored.
 *
 * @param c - The request context.
 * @param data - The deleted Clerk user.
 */
async function mirrorUserDeletion(c: AppContext, data: DeletedObjectJSON) {
  if (!data.id) {
    throw badRequest("user.deleted event names no user");
  }
  if (!(await mirrorDeletedClerkUser(c, data.id))) {
    logIgnoredClerkEvent(c, "user", data.id);
  }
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
           SET email = ?, updated_at = sdp_iso_now()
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
  // A Clerk user SDP has not linked yet joins whoever holds its email, so an
  // earlier Clerk user of theirs whose deletion never arrived is mirrored first.
  await mirrorMissedClerkUserDeletions(c, getDb(c.env), { email, clerkUserId: data.id });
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

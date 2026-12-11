import type { Context } from "hono";
import { getDb } from "@/db/client";
import { getLogger } from "@/runtime/logger";
import { describeError } from "@/runtime/money-path-events";
import { findClerkOrganizationId } from "@/services/clerk-organization-provisioning.service";
import { ClerkOrganizationsService } from "@/services/clerk-organizations.service";
import { retireOrganizationSecrets } from "@/services/jobs/retire-deleted-organization-secrets";
import type { Env } from "@/types/env";

type AppContext = Context<{ Bindings: Env }>;

/**
 * Mirrors a Clerk organization deletion into SDP: the organization is marked
 * deleted (which frees its creator's slot), pending invitations are revoked,
 * memberships removed and API keys revoked, in one batch. Its secrets are then
 * retired; the `retire-deleted-organization-secrets` sweep retries whatever
 * this leaves, so a failure there never fails the caller.
 *
 * @param c - The request context.
 * @param organizationId - The SDP organization.
 */
export async function mirrorDeletedClerkOrganization(
  c: AppContext,
  organizationId: string
): Promise<void> {
  const db = getDb(c.env);
  await db.batch([
    db
      .prepare(
        `UPDATE organizations
         SET status = 'deleted', deleted_at = COALESCE(deleted_at, sdp_iso_now()),
             updated_at = sdp_iso_now()
         WHERE id = ?`
      )
      .bind(organizationId),
    // A pending invitation is a way back in: accepting one re-activates a
    // removed membership in this organization. Invitations lock before
    // memberships, the same order sign-in admission takes them, so a
    // concurrent admission cannot deadlock the deletion.
    db
      .prepare(
        "UPDATE invitations SET status = 'revoked' WHERE organization_id = ? AND status = 'pending'"
      )
      .bind(organizationId),
    db
      .prepare("UPDATE organization_members SET status = 'removed' WHERE organization_id = ?")
      .bind(organizationId),
    db
      .prepare(
        `UPDATE api_keys
         SET status = 'revoked', revoked_at = sdp_iso_now()
         WHERE organization_id = ? AND status = 'active'`
      )
      .bind(organizationId),
  ]);

  try {
    await retireOrganizationSecrets(c.env, organizationId);
  } catch (error) {
    getLogger().warn(
      { requestId: c.get("requestId"), organizationId, ...describeError(error) },
      "webhooks: deleted organization secret retirement deferred to the sweep"
    );
  }
}

/**
 * Mirrors the deletion of an active organization whose Clerk organization
 * Clerk no longer has. An `organization.deleted` webhook can be lost (an
 * endpoint not subscribed, a delivery that failed for good), and the creator
 * would then hold a slot on an organization nobody can open. Only Clerk's 404
 * counts as deleted: Clerk never reuses an organization id, and any other
 * failure is thrown, so nothing is deleted on a read that failed.
 *
 * @param c - The request context.
 * @param organizationId - The SDP organization.
 * @returns Whether the deletion was mirrored.
 */
export async function mirrorMissedClerkOrganizationDeletion(
  c: AppContext,
  organizationId: string
): Promise<boolean> {
  const clerkOrganizationId = await findClerkOrganizationId(getDb(c.env), organizationId);
  if (clerkOrganizationId === null) {
    return false;
  }
  if (await new ClerkOrganizationsService(c.env).getOrganization(clerkOrganizationId)) {
    return false;
  }
  await mirrorDeletedClerkOrganization(c, organizationId);
  getLogger().warn(
    { requestId: c.get("requestId"), organizationId, clerkOrganizationId },
    "organizations: mirrored a Clerk organization deletion SDP never received"
  );
  return true;
}

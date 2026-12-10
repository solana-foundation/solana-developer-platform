import type { SdpEnvironment } from "@sdp/types/api-keys";
import {
  isClerkMembershipRestorationStatus,
  ORGANIZATION_ALREADY_CREATED_REASON,
  ORGANIZATION_STATUSES,
} from "@sdp/types/organizations";
import { assertNever } from "@sdp/types/payments";
import type { Context } from "hono";
import { z } from "zod";
import { type DatabaseClient, type DatabaseExecutor, getDb } from "@/db/client";
import { isPostgresUniqueViolation } from "@/db/postgres-utils";
import { conflict, internalError, notFound } from "@/lib/errors";
import { environmentAllowed } from "@/lib/production-entitlement";
import { created } from "@/lib/response";
import { requireClerkSignup } from "@/middleware/clerk-auth";
import type { ValidatedBodyContext } from "@/middleware/validate";
import { logEvent } from "@/runtime/money-path-events";
import { AuditService } from "@/services/audit.service";
import { mirrorMissedClerkOrganizationDeletion } from "@/services/clerk-organization-deletion.service";
import {
  ensureUniqueSlug,
  findClerkOrganizationId,
} from "@/services/clerk-organization-provisioning.service";
import { ClerkOrganizationsService } from "@/services/clerk-organizations.service";
import {
  auditedMembershipDeletionMirror,
  heldByAnyLinkedClerkUser,
} from "@/services/clerk-user-deletion.service";
import type { Env } from "@/types/env";
import { type OrganizationRow, toOrganizationResponse } from "./handlers";
import type { createOrganizationSchema } from "./schemas";

type AppContext = Context<{ Bindings: Env }>;

const ORGANIZATION_COLUMNS = "id, name, slug, tier, status, settings, created_at, updated_at";
const SLUG_ATTEMPTS = 3;
const DEFAULT_PROJECTS = [
  {
    name: "Default Sandbox Project",
    slug: "default-sandbox",
    description: "Default sandbox project",
    environment: "sandbox",
  },
  {
    name: "Default Production Project",
    slug: "default-production",
    description: "Default production project",
    environment: "production",
  },
] as const satisfies readonly {
  name: string;
  slug: string;
  description: string;
  environment: SdpEnvironment;
}[];
const organizationStatusSchema = z.object({ status: z.enum(ORGANIZATION_STATUSES) });

/**
 * Creates the caller's organization (ADR 0012), staged so that a retry after
 * any failure finishes it instead of starting another: the `provisioning` row
 * claims the caller's one-organization slot, then the Clerk organization and
 * the caller's `org:member` Clerk membership are created, then the admin
 * membership, both default projects and `active` commit with their audit
 * record. Every step resumes from what the previous attempt stored; the
 * creator's unique slot is the request's idempotency key, so a retry naming
 * another name is refused. A creator who no longer belongs to the organization
 * they created holds no slot, and a retry of a finished one restores the
 * caller's Clerk membership when a deleted Clerk account took it. With
 * `organizationId` the request only reopens that organization.
 */
export const createOrganization = async (
  c: ValidatedBodyContext<typeof createOrganizationSchema>
) => {
  const signup = requireClerkSignup(c);
  const { name, organizationId } = c.req.valid("json");
  const db = getDb(c.env);

  const organization = await claimOrganization(c, db, {
    name,
    organizationId,
    creatorUserId: signup.userId,
  });
  // An active organization is a retry of a request that finished, answered
  // only while its creator still belongs to it in SDP: then their Clerk
  // membership is restored if Clerk lost it, and nothing else is written. A
  // creator SDP removed is never re-added; their slot was freed by the claim.
  const clerkOrganizationId =
    organization.status === "active"
      ? await restoreCreatorClerkMembership(c, {
          organizationId: organization.id,
          clerkOrganizationId: await readClerkOrganizationId(db, organization.id),
          creatorUserId: signup.userId,
          clerkUserId: signup.clerkUserId,
        })
      : await provisionClerkOrganization(c, { organization, clerkUserId: signup.clerkUserId });
  if (organization.status === "provisioning") {
    await activateOrganization(c, {
      organizationId: organization.id,
      creatorUserId: signup.userId,
    });
  }

  const active = await db
    .prepare(`SELECT ${ORGANIZATION_COLUMNS} FROM organizations WHERE id = ?`)
    .bind(organization.id)
    .first<OrganizationRow>();
  if (!active) {
    throw internalError("Created organization is missing");
  }
  return created(c, { organization: toOrganizationResponse(active), clerkOrganizationId });
};

/**
 * Inserts the organization as `provisioning`, or returns the one the caller
 * already created. The insert is the claim: the creator's unique index decides
 * concurrent attempts before anything reaches Clerk. An active organization
 * whose creator no longer belongs to it releases the slot first, so a person
 * removed from their organization, or whose Clerk user was deleted, can create
 * another (HOO-2221 counts the organizations a person created and still holds).
 * So does one whose Clerk organization Clerk no longer has: its deletion is
 * mirrored, as the lost `organization.deleted` webhook would have.
 *
 * @param c - The request context.
 * @param db - The database.
 * @param params.name - The requested name.
 * @param params.creatorUserId - The caller.
 * @returns The caller's organization.
 */
async function claimOrganization(
  c: AppContext,
  db: DatabaseClient,
  params: { name: string; organizationId?: string; creatorUserId: string }
): Promise<OrganizationRow> {
  let existing =
    params.organizationId === undefined
      ? await insertClaim(db, params)
      : await findOwnClaim(db, { ...params, organizationId: params.organizationId });
  // A provisioning organization can be mapped to a Clerk organization already
  // (its membership write failed), so Clerk is asked about it too.
  if (
    (existing.status === "active" && (await releaseAbandonedSlot(db, existing.id, params))) ||
    ((existing.status === "active" || existing.status === "provisioning") &&
      (await mirrorMissedClerkOrganizationDeletion(c, existing.id)))
  ) {
    // Reopening names one organization: once it is gone, nothing is created
    // in its place.
    if (params.organizationId !== undefined) {
      throw notFound("Organization");
    }
    existing = await insertClaim(db, params);
  }
  // The name is part of the claim: a retry finishes the organization it
  // started, and another name is a second organization, which a person may
  // not create. The refusal names it, so the caller can open it instead.
  if (existing.name !== params.name) {
    throw conflict("You have already created an organization", {
      reason: ORGANIZATION_ALREADY_CREATED_REASON,
      organizationName: existing.name,
      organizationId: existing.id,
    });
  }
  if (existing.status === "suspended") {
    throw conflict("Your organization is suspended");
  }
  return existing;
}

/**
 * The organization the caller asks to reopen, while it holds their slot.
 *
 * @param db - The database.
 * @param params.organizationId - The organization to reopen.
 * @param params.creatorUserId - The caller.
 * @returns The organization.
 */
async function findOwnClaim(
  db: DatabaseClient,
  params: { organizationId: string; creatorUserId: string }
): Promise<OrganizationRow> {
  const existing = await db
    .prepare(
      `SELECT ${ORGANIZATION_COLUMNS} FROM organizations
        WHERE id = ? AND created_by_user_id = ? AND status <> 'deleted'`
    )
    .bind(params.organizationId, params.creatorUserId)
    .first<OrganizationRow>();
  if (!existing) {
    throw notFound("Organization");
  }
  return existing;
}

/**
 * Inserts the `provisioning` row unless the caller holds a slot, and reads the
 * organization holding it.
 *
 * @param db - The database.
 * @param params.name - The requested name.
 * @param params.creatorUserId - The caller.
 * @returns The organization in the caller's slot.
 */
async function insertClaim(
  db: DatabaseClient,
  params: { name: string; creatorUserId: string }
): Promise<OrganizationRow> {
  // The creator's slot is decided by ON CONFLICT; a unique violation is then
  // only the slug, which another organization took between the check and the
  // insert, so a fresh one is tried.
  const id = `org_${crypto.randomUUID()}`;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await db
        .prepare(
          `INSERT INTO organizations (id, name, slug, status, created_by_user_id)
           VALUES (?, ?, ?, 'provisioning', ?)
           ON CONFLICT (created_by_user_id) WHERE created_by_user_id IS NOT NULL AND status <> 'deleted'
           DO NOTHING`
        )
        .bind(id, params.name, await ensureUniqueSlug(db, params.name, id), params.creatorUserId)
        .run();
      break;
    } catch (error) {
      if (!isPostgresUniqueViolation(error) || attempt === SLUG_ATTEMPTS) {
        throw error;
      }
    }
  }

  const existing = await db
    .prepare(
      `SELECT ${ORGANIZATION_COLUMNS} FROM organizations
        WHERE created_by_user_id = ? AND status <> 'deleted'`
    )
    .bind(params.creatorUserId)
    .first<OrganizationRow>();
  if (!existing) {
    throw internalError("Organization claim is missing");
  }
  return existing;
}

/**
 * Releases the caller's slot on an active organization they no longer belong
 * to. A provisioning organization has no membership yet and a suspended one
 * stays held: leaving it is no way around its suspension.
 *
 * @param db - The database.
 * @param organizationId - The organization in the caller's slot.
 * @param params.creatorUserId - The caller.
 * @returns Whether the slot was released.
 */
async function releaseAbandonedSlot(
  db: DatabaseClient,
  organizationId: string,
  params: { creatorUserId: string }
): Promise<boolean> {
  const released = await db
    .prepare(
      `UPDATE organizations SET created_by_user_id = NULL, updated_at = sdp_iso_now()
        WHERE id = ? AND created_by_user_id = ? AND status = 'active'
          AND NOT EXISTS (
                SELECT 1 FROM organization_members
                 WHERE organization_id = organizations.id AND user_id = ? AND status = 'active')
        RETURNING id`
    )
    .bind(organizationId, params.creatorUserId, params.creatorUserId)
    .first<{ id: string }>();
  return released !== null;
}

/**
 * The Clerk organization an active organization maps to.
 *
 * @param db - The database.
 * @param organizationId - The SDP organization.
 * @returns The Clerk organization id.
 */
async function readClerkOrganizationId(
  db: DatabaseClient,
  organizationId: string
): Promise<string> {
  const clerkOrganizationId = await findClerkOrganizationId(db, organizationId);
  if (clerkOrganizationId === null) {
    throw internalError("Active organization has no Clerk organization");
  }
  return clerkOrganizationId;
}

interface RestorationRow {
  restored_to: string | null;
  restoration_status: string | null;
  claim_is_recent: boolean | null;
  linked_after_admission: boolean;
}

/**
 * What a request whose Clerk user lacks the membership does next, from where
 * the member's restoration stands: claim a restoration for this Clerk user,
 * finish one it claimed recently and Clerk has not confirmed, or refuse (the
 * gap is an operator's removal).
 *
 * @param member - The active member's restoration, or null when SDP no longer admits them.
 * @param clerkUserId - The caller's Clerk user.
 */
function restorationStep(
  member: RestorationRow | null,
  clerkUserId: string
): "claim" | "finish" | "refuse" {
  if (member === null) {
    return "refuse";
  }
  if (member.restored_to !== clerkUserId) {
    // Restoring this Clerk user for the first time: only one linked after
    // admission lost the membership with a deleted Clerk account.
    return member.linked_after_admission ? "claim" : "refuse";
  }
  const status = member.restoration_status;
  if (status === null || !isClerkMembershipRestorationStatus(status)) {
    throw internalError("Unknown Clerk membership restoration status");
  }
  switch (status) {
    case "claimed":
      return member.claim_is_recent === true ? "finish" : "refuse";
    case "confirmed":
      return "refuse";
    default:
      return assertNever(status);
  }
}

/**
 * How long a restoration claimed but not yet confirmed counts as unfinished: a
 * request in the same window finishes it; after, the gap reads as a removal.
 */
const UNFINISHED_RESTORATION_WINDOW = "5 minutes";

/**
 * Restores the caller's `org:member` Clerk membership of their active
 * organization when Clerk lists none, only when the loss is explained by a
 * deleted Clerk account: the caller's Clerk user was linked after SDP admitted
 * them, so it never held the membership, and a person who signs in again
 * under a new Clerk user would otherwise never see the organization they hold.
 * Each Clerk user is restored once (`clerk_membership_restored_to`, claimed
 * before Clerk is asked and confirmed once it holds it): once confirmed, if it lacks the membership again, an
 * operator removed it.
 * A Clerk user SDP admitted that Clerk no longer lists was removed in Clerk by
 * an operator, so that removal is mirrored instead (ADR 0012) and the request
 * refused; restoring it would undo the operator.
 *
 * Admission is read under the membership row lock in the same transaction as
 * the Clerk write: a removal (an admin's, or a mirrored Clerk deletion) takes
 * that lock too, so it either lands first and the retry is refused, or waits
 * and then finds the membership back in Clerk. The organization row is locked
 * first, the order every membership write takes, so concurrent retries add it
 * once.
 *
 * @param c - The request context.
 * @param params.organizationId - The SDP organization.
 * @param params.clerkOrganizationId - Its Clerk organization.
 * @param params.creatorUserId - The caller's SDP user.
 * @param params.clerkUserId - The caller's Clerk user.
 * @returns The Clerk organization id.
 */
async function restoreCreatorClerkMembership(
  c: AppContext,
  params: {
    organizationId: string;
    clerkOrganizationId: string;
    creatorUserId: string;
    clerkUserId: string;
  }
): Promise<string> {
  const held = await ensureClerkMembership(
    c,
    params.organizationId,
    { organizationId: params.clerkOrganizationId, userId: params.clerkUserId },
    {
      assertAdmitted: async (tx) => {
        const member = await tx
          .prepare(
            `SELECT id FROM organization_members
              WHERE organization_id = ? AND user_id = ? AND status = 'active'
                FOR UPDATE`
          )
          .bind(params.organizationId, params.creatorUserId)
          .first<{ id: string }>();
        if (!member) {
          throw conflict("You have already created an organization");
        }
      },
      claimAddition: async (tx) => {
        const step = restorationStep(
          await tx
            .prepare(
              `SELECT m.clerk_membership_restored_to AS restored_to,
                      m.clerk_membership_restoration_status AS restoration_status,
                      m.clerk_membership_restoration_claimed_at
                        > now() - interval '${UNFINISHED_RESTORATION_WINDOW}' AS claim_is_recent,
                      EXISTS (
                        SELECT 1 FROM auth_user_identities aui
                         WHERE aui.provider = 'clerk' AND aui.provider_user_id = ?
                           AND aui.user_id = m.user_id
                           AND sdp_parse_timestamp(aui.created_at) > sdp_parse_timestamp(m.created_at)
                      ) AS linked_after_admission
                 FROM organization_members m
                WHERE m.organization_id = ? AND m.user_id = ? AND m.status = 'active'`
            )
            .bind(params.clerkUserId, params.organizationId, params.creatorUserId)
            .first<RestorationRow>(),
          params.clerkUserId
        );
        switch (step) {
          case "claim":
            await tx
              .prepare(
                `UPDATE organization_members
                    SET clerk_membership_restored_to = ?,
                        clerk_membership_restoration_status = 'claimed',
                        clerk_membership_restoration_claimed_at = now()
                  WHERE organization_id = ? AND user_id = ? AND status = 'active'`
              )
              .bind(params.clerkUserId, params.organizationId, params.creatorUserId)
              .run();
            return true;
          case "finish":
            return true;
          case "refuse":
            return false;
          default:
            return assertNever(step);
        }
      },
      confirmAddition: async (tx) => {
        await tx
          .prepare(
            `UPDATE organization_members SET clerk_membership_restoration_status = 'confirmed'
              WHERE organization_id = ? AND user_id = ? AND clerk_membership_restored_to = ?
                AND clerk_membership_restoration_status = 'claimed'`
          )
          .bind(params.organizationId, params.creatorUserId, params.clerkUserId)
          .run();
      },
    }
  );
  if (!held) {
    await auditedMembershipDeletionMirror(c, {
      organizationId: params.organizationId,
      userId: params.creatorUserId,
      heldInClerk: heldByAnyLinkedClerkUser(c, {
        clerkOrganizationId: params.clerkOrganizationId,
        userId: params.creatorUserId,
        deletedClerkUserId: null,
      }),
    });
    throw conflict("Your access to this organization was removed");
  }
  return params.clerkOrganizationId;
}

/**
 * Adds the Clerk membership unless Clerk lists it, holding the organization's
 * row lock across each read and write.
 *
 * A guarded addition is claimed first, in a transaction committed before Clerk
 * is asked to add it, so a lost Clerk answer or a failed transaction afterwards
 * still leaves the claim recorded. The claim is confirmed once Clerk holds the
 * membership; until then (for a bounded time) a concurrent or repeated request
 * finishes the addition instead of reading the gap as a removal.
 *
 * @param c - The request context.
 * @param organizationId - The SDP organization whose row is locked.
 * @param membership - The Clerk organization and user.
 * @param guard.assertAdmitted - Refuses the request; runs under the lock before Clerk is asked, in each transaction.
 * @param guard.claimAddition - Records that a membership Clerk lacks will be added, or returns false when it may not be.
 * @param guard.confirmAddition - Records that Clerk holds the claimed membership, in the transaction that added it.
 * @returns Whether Clerk holds the membership once this returns.
 */
async function ensureClerkMembership(
  c: AppContext,
  organizationId: string,
  membership: { organizationId: string; userId: string },
  guard: {
    assertAdmitted?: (tx: DatabaseExecutor) => Promise<void>;
    claimAddition?: (tx: DatabaseExecutor) => Promise<boolean>;
    confirmAddition?: (tx: DatabaseExecutor) => Promise<void>;
  } = {}
): Promise<boolean> {
  const clerk = new ClerkOrganizationsService(c.env);
  const underLock = <T>(step: (tx: DatabaseExecutor) => Promise<T>): Promise<T> =>
    getDb(c.env).transaction(async (tx) => {
      await tx
        .prepare("SELECT id FROM organizations WHERE id = ? FOR UPDATE")
        .bind(organizationId)
        .first();
      await guard.assertAdmitted?.(tx);
      return step(tx);
    });
  const { claimAddition } = guard;
  if (claimAddition) {
    const claim = await underLock(async (tx) => {
      if (await clerk.hasOrganizationMembership(membership)) {
        return "held";
      }
      return (await claimAddition(tx)) ? "claimed" : "refused";
    });
    if (claim !== "claimed") {
      return claim === "held";
    }
  }
  return underLock(async (tx) => {
    if (!(await clerk.hasOrganizationMembership(membership))) {
      await clerk.createOrganizationMembership(membership);
    }
    await guard.confirmAddition?.(tx);
    return true;
  });
}

/**
 * Creates the Clerk organization and the caller's `org:member` membership of
 * it, unless an earlier attempt did. The organization row stays locked across
 * each Clerk step, so concurrent attempts create one Clerk organization and
 * one membership; a
 * crash between Clerk's answer and the mapping insert leaves an empty Clerk
 * organization SDP never maps, which no one can sign in to.
 *
 * @param c - The request context.
 * @param params.organization - The caller's organization.
 * @param params.clerkUserId - The caller's Clerk user id.
 * @returns The Clerk organization id.
 */
async function provisionClerkOrganization(
  c: AppContext,
  params: { organization: OrganizationRow; clerkUserId: string }
): Promise<string> {
  const clerk = new ClerkOrganizationsService(c.env);
  const clerkOrganizationId = await getDb(c.env).transaction(async (tx) => {
    await tx
      .prepare("SELECT id FROM organizations WHERE id = ? FOR UPDATE")
      .bind(params.organization.id)
      .first();
    const mapped = await findClerkOrganizationId(tx, params.organization.id);
    if (mapped !== null) {
      return mapped;
    }
    const createdId = await clerk.createOrganization({
      name: params.organization.name,
      sdpOrganizationId: params.organization.id,
    });
    await tx
      .prepare(
        `INSERT INTO auth_organization_identities (id, provider, provider_org_id, organization_id, slug)
         VALUES (?, 'clerk', ?, ?, ?)`
      )
      .bind(
        `aoi_${crypto.randomUUID()}`,
        createdId,
        params.organization.id,
        params.organization.slug
      )
      .run();
    return createdId;
  });

  // A separate transaction under the same lock: a failed membership call must
  // not roll back the mapping of a Clerk organization that now exists, and
  // concurrent attempts must not both add the membership.
  await ensureClerkMembership(c, params.organization.id, {
    organizationId: clerkOrganizationId,
    userId: params.clerkUserId,
  });
  return clerkOrganizationId;
}

/**
 * Makes the caller the organization's admin with both default projects and
 * activates it, recorded in the same transaction. An organization already
 * active is a retry of a request that finished, and records nothing.
 *
 * @param c - The request context.
 * @param params.organizationId - The organization.
 * @param params.creatorUserId - The caller.
 */
async function activateOrganization(
  c: AppContext,
  params: { organizationId: string; creatorUserId: string }
): Promise<void> {
  const activated = await new AuditService(getDb(c.env)).logWithin(c, async (tx) => {
    const current = await tx
      .prepare("SELECT status FROM organizations WHERE id = ? FOR UPDATE")
      .bind(params.organizationId)
      .first<Record<string, unknown>>();
    if (!current) {
      throw internalError("Provisioning organization is missing");
    }
    const { status } = organizationStatusSchema.parse(current);
    // A concurrent attempt activated it first.
    if (status !== "provisioning") {
      return { entry: null, result: false };
    }
    await tx
      .prepare(
        `INSERT INTO organization_members (id, organization_id, user_id, role, status)
         VALUES (?, ?, ?, 'admin', 'active')
         ON CONFLICT (organization_id, user_id) DO NOTHING`
      )
      .bind(`mem_${crypto.randomUUID()}`, params.organizationId, params.creatorUserId)
      .run();
    // Only the environments this deployment admits: the sandbox one alone on a devnet-only
    // deployment, the production one alone on a mainnet-only one.
    const defaultProjects = DEFAULT_PROJECTS.filter((project) =>
      environmentAllowed(c.env, project.environment)
    );
    await tx
      .prepare(
        `INSERT INTO projects (id, organization_id, name, slug, description, environment, status, created_by)
         VALUES ${defaultProjects.map(() => "('prj_' || gen_random_uuid(), ?, ?, ?, ?, ?, 'active', ?)").join(", ")}
         ON CONFLICT (organization_id, slug) DO NOTHING`
      )
      .bind(
        ...defaultProjects.flatMap((project) => [
          params.organizationId,
          project.name,
          project.slug,
          project.description,
          project.environment,
          params.creatorUserId,
        ])
      )
      .run();
    await tx
      .prepare(
        `INSERT INTO project_members (id, project_id, user_id)
         SELECT 'pm_' || gen_random_uuid(), id, ?
           FROM projects
          WHERE organization_id = ? AND status = 'active'
         ON CONFLICT (project_id, user_id) DO NOTHING`
      )
      .bind(params.creatorUserId, params.organizationId)
      .run();
    await tx
      .prepare(
        `UPDATE organizations SET status = 'active', updated_at = sdp_iso_now()
          WHERE id = ? AND status = 'provisioning'`
      )
      .bind(params.organizationId)
      .run();
    return {
      entry: {
        action: "create",
        resourceType: "organization",
        resourceId: params.organizationId,
        organizationId: params.organizationId,
        userId: params.creatorUserId,
      },
      result: true,
    };
  });
  if (activated) {
    logEvent("info", {
      event: "sdp_api_organization_created",
      organization_id: params.organizationId,
      user_id: params.creatorUserId,
    });
  }
}

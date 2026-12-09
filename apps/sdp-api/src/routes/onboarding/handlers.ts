import { CUSTODY_PROVIDERS, type CustodyProvider } from "@sdp/types/custody";
import { normalizeOrganizationTier, type OrganizationSettings } from "@sdp/types/organizations";
import { normalizeNullableStoredTimestamp, normalizeStoredTimestamp } from "@sdp/types/timestamps";
import type { Context } from "hono";
import { getDb } from "@/db/client";
import { parseOptionalPostgresJson } from "@/db/postgres-utils";
import { notFound } from "@/lib/errors";
import { projectOrganizationSettings } from "@/lib/organization-access";
import { success } from "@/lib/response";
import { getAuthorized } from "@/middleware/authorize";
import { getProjectProviderAvailability } from "@/services/provider-availability.service";
import type { Env } from "@/types/env";
import type { OnboardingAccess } from "./access";
import { ONBOARDING_VERSION, resolveOnboardingSetup } from "./state";

type AppContext = Context<{ Bindings: Env }>;

async function fetchOrganization(db: DatabaseClient, orgId: string) {
  const org = await db
    .prepare(
      `SELECT id, name, slug, tier, status, settings, onboarding_completed_at,
              onboarding_version, created_at, updated_at
       FROM organizations WHERE id = ?`
    )
    .bind(orgId)
    .first<{
      id: string;
      name: string;
      slug: string;
      tier: string;
      status: string;
      settings: string | null;
      onboarding_completed_at: string | null;
      onboarding_version: number;
      created_at: string;
      updated_at: string;
    }>();

  if (!org) {
    throw notFound("Organization");
  }
  const storedSettings = parseOptionalPostgresJson<OrganizationSettings>(org.settings);

  return {
    id: org.id,
    name: org.name,
    slug: org.slug,
    tier: normalizeOrganizationTier(org.tier),
    status: org.status as "active" | "suspended" | "deleted",
    settings: storedSettings === null ? null : projectOrganizationSettings(storedSettings),
    createdAt: normalizeStoredTimestamp(org.created_at),
    updatedAt: normalizeStoredTimestamp(org.updated_at),
    onboardingCompletedAt: normalizeNullableStoredTimestamp(org.onboarding_completed_at),
    onboardingVersion: org.onboarding_version,
  };
}

/**
 * The distinct custody providers backing the organization's default sandbox
 * project: every provider SDP provides there as Managed custody and every
 * provider with an active BYOK connection there, in `CUSTODY_PROVIDERS` order.
 * Read from one snapshot so a project or connection that changes mid-read is
 * never half reported.
 *
 * @param env - Process environment the Managed availability is decided against.
 * @param db - Database client.
 * @param organizationId - The organization whose default sandbox project is read.
 * @returns The providers in tuple order, empty when the organization has no active default sandbox project.
 */
async function fetchCustodyProviders(
  env: Env,
  db: DatabaseClient,
  organizationId: string
): Promise<CustodyProvider[]> {
  return db.transaction(async (tx) => {
    await tx.queryMany("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    const project = await tx.queryOne<{ id: string }>(
      `SELECT id
         FROM projects
        WHERE organization_id = ?
          AND slug = 'default-sandbox'
          AND environment = 'sandbox'
          AND status = 'active'`,
      [organizationId]
    );
    if (!project) {
      return [];
    }
    const scope = { organizationId, projectId: project.id };
    const availability = await getProjectProviderAvailability(env, tx, scope);
    const connections = await tx.queryMany<{ provider: string }>(
      `SELECT DISTINCT provider
         FROM custody_connections
        WHERE organization_id = ?
          AND project_id = ?
          AND status = 'active'`,
      [scope.organizationId, scope.projectId]
    );

    const backed = new Set<string>(connections.map((row) => row.provider));
    for (const entry of availability.providers) {
      if (entry.family === "custody" && entry.modes.includes("managed")) {
        backed.add(entry.provider);
      }
    }
    return CUSTODY_PROVIDERS.filter((provider) => backed.has(provider));
  });
}

async function buildOnboardingSetup(params: {
  canManage: boolean;
  env: Env;
  db: DatabaseClient;
  organization: Awaited<ReturnType<typeof fetchOrganization>>;
}) {
  const custodyProviders = await fetchCustodyProviders(
    params.env,
    params.db,
    params.organization.id
  );
  return resolveOnboardingSetup({
    completedAt: params.organization.onboardingCompletedAt,
    custodyProviders,
    version: params.organization.onboardingVersion ?? ONBOARDING_VERSION,
    canManage: params.canManage,
  });
}

export const getOnboardingStatus = async (c: AppContext) => {
  const { session, memberRole } = getAuthorized<OnboardingAccess>(c);

  if (!session.organizationId) {
    return success(c, { linked: false, organization: null, setup: null });
  }

  const db = getDb(c.env);
  const organization = await fetchOrganization(db, session.organizationId);
  const setup = await buildOnboardingSetup({
    canManage: memberRole === "admin",
    env: c.env,
    db,
    organization,
  });
  const { onboardingCompletedAt: _, onboardingVersion: __, ...organizationResponse } = organization;
  return success(c, { linked: true, organization: organizationResponse, setup });
};

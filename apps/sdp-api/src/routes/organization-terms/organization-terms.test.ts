import { organizationTermsSchema, SDP_TERMS } from "@sdp/types/mainnet-access";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { runWithSystemDatabaseIdentity } from "@/db/identity";
import { app } from "@/index";
import { deliverAdminAlerts } from "@/services/admin-alerts/deliver";
import { checkTermsNotice, enqueueTermsNotices } from "@/services/admin-alerts/enqueue";
import { TEST_SEEDED_API_KEY } from "@/test/fixtures/api-keys";
import { TEST_ORG, TEST_USER } from "@/test/fixtures/organizations";
import { signSeededClerkMember } from "@/test/helpers/clerk-member";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";

const ORGANIZATION_ID = TEST_SEEDED_API_KEY.organizationId;
const VIEWER = { id: "usr_terms_viewer", email: "viewer@example.com" };
const memberTermsSchema = z.object({ data: z.object({ terms: organizationTermsSchema }) });
const ACCEPTANCE = { termsVersion: SDP_TERMS.version, acceptTerms: true };

let adminToken: string;
let viewerToken: string;

function accept(body: unknown, token = adminToken, orgId = ORGANIZATION_ID) {
  return app.request(
    `/v1/organizations/${orgId}/terms-acceptance`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    env
  );
}

async function terms(token = adminToken, bindings: typeof env = env) {
  const response = await app.request(
    "/v1/members/me",
    { headers: { Authorization: `Bearer ${token}` } },
    bindings
  );
  expect(response.status).toBe(200);
  return memberTermsSchema.parse(await response.json()).data.terms;
}

function acceptances() {
  return getDb(env).queryMany(
    "SELECT terms_version, accepted_by_user_id FROM organization_terms_acceptances WHERE organization_id = ?",
    [ORGANIZATION_ID]
  );
}

function acceptanceAudits() {
  return getDb(env).queryMany(
    "SELECT id FROM audit_logs WHERE organization_id = ? AND metadata::text LIKE '%terms_accepted%'",
    [ORGANIZATION_ID]
  );
}

const ENFORCED_FROM = "2026-12-22T00:00:00.000Z";
const { enforcedFrom } = SDP_TERMS;
afterEach(() => {
  SDP_TERMS.enforcedFrom = enforcedFrom;
});

function check(bindings: typeof env = env) {
  return runWithSystemDatabaseIdentity("script:backoffice-ops", () => checkTermsNotice(bindings));
}

function enqueue(now: string) {
  return runWithSystemDatabaseIdentity("admin-alert-emails", () =>
    enqueueTermsNotices(env, new Date(now))
  );
}

/** Seeded organizations are created now, so the ones the terms were updated for are backdated. */
function createdAt(instant: string) {
  return getDb(env).execute("UPDATE organizations SET created_at = ? WHERE id = ?", [
    instant,
    ORGANIZATION_ID,
  ]);
}

beforeEach(async () => {
  await seedTestDatabase(env);
  await clearKVStores(env);
  const db = getDb(env);
  await db
    .prepare("INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, ?, ?)")
    .bind(ORGANIZATION_ID, "Acme Pay", TEST_ORG.slug, TEST_ORG.tier, TEST_ORG.status)
    .run();
  for (const [user, role] of [
    [TEST_USER, "admin"],
    [VIEWER, "viewer"],
  ] as const) {
    await db
      .prepare("INSERT INTO users (id, email, name, status) VALUES (?, ?, NULL, 'active')")
      .bind(user.id, user.email)
      .run();
    await db
      .prepare(
        "INSERT INTO organization_members (id, organization_id, user_id, role, status) VALUES (?, ?, ?, ?, 'active')"
      )
      .bind(`mem_${user.id}`, ORGANIZATION_ID, user.id, role)
      .run();
  }
  await seedDefaultProjects(db, {
    organizationId: ORGANIZATION_ID,
    createdBy: TEST_USER.id,
    members: [TEST_USER.id, VIEWER.id],
    productionEntitled: false,
  });
  adminToken = await signSeededClerkMember(env, db, TEST_USER.id, ORGANIZATION_ID);
  viewerToken = await signSeededClerkMember(env, db, VIEWER.id, ORGANIZATION_ID);
});

describe("Terms of Use acceptance", () => {
  it("is owed by the whole organization until one admin accepts, and is recorded once", async () => {
    expect(await terms(viewerToken)).toEqual({
      version: SDP_TERMS.version,
      acceptanceRequired: true,
    });

    expect((await accept(ACCEPTANCE)).status).toBe(200);
    expect((await accept(ACCEPTANCE)).status).toBe(200);

    expect(await terms(viewerToken)).toEqual({
      version: SDP_TERMS.version,
      acceptanceRequired: false,
    });
    expect(await acceptances()).toEqual([
      { terms_version: SDP_TERMS.version, accepted_by_user_id: TEST_USER.id },
    ]);
    expect(await acceptanceAudits()).toHaveLength(1);
  });

  it("refuses a non-admin, another organization, an older version and a missing consent", async () => {
    expect((await accept(ACCEPTANCE, viewerToken)).status).toBe(403);
    expect((await accept(ACCEPTANCE, adminToken, "org_other")).status).toBe(403);
    expect((await accept({ ...ACCEPTANCE, termsVersion: "2026-11-03" })).status).toBe(409);
    expect((await accept({ termsVersion: SDP_TERMS.version })).status).toBe(400);
    expect(await acceptances()).toEqual([]);
  });

  it("keeps neither the acceptance nor its audit entry when the audit write fails", async () => {
    const db = getDb(env);
    await db.execute(`ALTER TABLE audit_logs ADD CONSTRAINT test_fail_terms_audit
      CHECK (metadata::text NOT LIKE '%terms_accepted%') NOT VALID`);
    try {
      expect((await accept(ACCEPTANCE)).status).toBe(500);
    } finally {
      await db.execute("ALTER TABLE audit_logs DROP CONSTRAINT test_fail_terms_audit");
    }
    expect(await acceptances()).toEqual([]);
    expect(await acceptanceAudits()).toEqual([]);
    expect(await terms()).toMatchObject({ acceptanceRequired: true });

    expect((await accept(ACCEPTANCE)).status).toBe(200);
    expect(await acceptanceAudits()).toHaveLength(1);
  });

  it("asks again when only an earlier version was accepted", async () => {
    await getDb(env).execute(
      `INSERT INTO organization_terms_acceptances (organization_id, terms_version, accepted_by_user_id)
       VALUES (?, '2026-11-03', ?)`,
      [ORGANIZATION_ID, TEST_USER.id]
    );
    expect(await terms()).toMatchObject({ acceptanceRequired: true });
  });

  it("asks nothing of a test automation organization, emails it nothing, and keeps the mark when its settings change", async () => {
    await getDb(env).execute("UPDATE organizations SET settings = ? WHERE id = ?", [
      JSON.stringify({ testAutomationOrg: true }),
      ORGANIZATION_ID,
    ]);
    expect(await terms(viewerToken)).toMatchObject({ acceptanceRequired: false });
    expect(await check()).toMatchObject({ organizations: 0, admins: 0 });

    const updated = await app.request(
      `/v1/organizations/${ORGANIZATION_ID}`,
      {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ settings: { defaultEnvironment: "sandbox" } }),
      },
      env
    );
    expect(updated.status).toBe(200);
    expect(await terms()).toMatchObject({ acceptanceRequired: false });
  });

  it("asks nothing of an organization still waiting for mainnet on a mainnet-only deployment", async () => {
    // Copied here because seeding the members adds the Clerk issuer to `env`.
    const mainnetOnly = { ...env, SDP_ALLOW_SANDBOX_PROJECTS: "false" };
    expect(await terms(adminToken, mainnetOnly)).toMatchObject({ acceptanceRequired: false });
    expect(await check(mainnetOnly)).toMatchObject({ organizations: 0 });
  });
});

describe("updated terms email", () => {
  const emailEnv = {
    ...env,
    ITERABLE_API_URL: "https://api.iterable.com",
    ITERABLE_API_KEY: "0123456789abcdef0123456789abcdef",
    ITERABLE_TRANSACTIONAL_CAMPAIGN_ID: "1",
    FRONTEND_URL: "https://dashboard.example.com",
  };

  it("emails each admin once from the moment the terms are enforced, with a link to accept", async () => {
    SDP_TERMS.enforcedFrom = ENFORCED_FROM;
    await createdAt("2026-12-01T00:00:00.000Z");
    expect(await check()).toEqual({
      operation: "terms-check",
      termsVersion: SDP_TERMS.version,
      enforcedFrom: ENFORCED_FROM,
      organizations: 1,
      admins: 1,
    });
    expect(await enqueue("2026-12-21T23:59:59.000Z")).toEqual({ alerts: 0 });
    expect(await enqueue(ENFORCED_FROM)).toEqual({ alerts: 1 });
    expect(await enqueue(ENFORCED_FROM)).toEqual({ alerts: 0 });
    expect(await check()).toMatchObject({ organizations: 0, admins: 0 });

    const iterable = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json({ code: "Success" }));
    const delivered = await runWithSystemDatabaseIdentity("admin-alert-emails", () =>
      deliverAdminAlerts(emailEnv)
    );
    const bodies = iterable.mock.calls.map(([, init]) => String(init?.body));
    iterable.mockRestore();

    expect(delivered).toMatchObject({ sent: 1, failed: 0 });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(TEST_USER.email);
    expect(bodies[0]).toContain("Accept the updated SDP Terms of Use for Acme Pay");
    expect(bodies[0]).toContain(
      `https://dashboard.example.com/accept-terms?organization=clerk_org_${ORGANIZATION_ID}`
    );
  });

  it("emails nobody while no date is set", async () => {
    SDP_TERMS.enforcedFrom = null;
    expect(await check()).toMatchObject({ enforcedFrom: null, organizations: 1 });
    expect(await enqueue("2999-01-01T00:00:00.000Z")).toEqual({ alerts: 0 });
  });

  it("leaves out an organization that accepted early or was created after the date", async () => {
    SDP_TERMS.enforcedFrom = ENFORCED_FROM;
    await createdAt("2026-12-23T00:00:00.000Z");
    expect(await enqueue("2026-12-24T00:00:00.000Z")).toEqual({ alerts: 0 });

    await createdAt("2026-12-01T00:00:00.000Z");
    expect((await accept(ACCEPTANCE)).status).toBe(200);
    expect(await enqueue("2026-12-24T00:00:00.000Z")).toEqual({ alerts: 0 });
  });
});

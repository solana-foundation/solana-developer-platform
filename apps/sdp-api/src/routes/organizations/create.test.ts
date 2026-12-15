import {
  ORGANIZATION_ALREADY_CREATED_REASON,
  type OrganizationStatus,
} from "@sdp/types/organizations";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { app } from "@/index";
import { DASHBOARD_ACTOR_MAX_REQUESTS } from "@/middleware/rate-limit";
import { readAuditActions } from "@/test/helpers/audit-logs";
import {
  clerkHeadersWithoutProject,
  ensureTestClerkIssuer,
  signTestClerkClaims,
  signTestClerkJwt,
} from "@/test/helpers/clerk";
import {
  type ClerkBackend,
  type ClerkBackendAnswer,
  stubClerkBackend,
} from "@/test/helpers/clerk-backend";
import { env } from "@/test/helpers/env";
import { recordLoggedEvents } from "@/test/helpers/log-events";
import { holdTransaction, untilLockWaiters } from "@/test/helpers/row-locks";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores, seedRateLimit } from "@/test/mocks/kv";

const NAME = "Acme Labs";
const CLERK_USER_ID = "user_clerk_org_creator";
const EMAIL = "org-creator@example.com";
const CLERK_ORG_ID = "org_clerk_org_creator";
const MEMBERSHIPS_PATH = `/organizations/${CLERK_ORG_ID}/memberships`;

const FIRST_SIGN_IN: ClerkBackendAnswer = {
  status: 200,
  body: {
    id: CLERK_USER_ID,
    primary_email_address_id: "idn_org_creator",
    email_addresses: [
      { id: "idn_org_creator", email_address: EMAIL, verification: { status: "verified" } },
    ],
  },
};
const CLERK_ORGANIZATION: ClerkBackendAnswer = { status: 200, body: { id: CLERK_ORG_ID } };
/** Clerk still has the organization: GET /organizations/:id. */
const CLERK_ORGANIZATION_READ: ClerkBackendAnswer = {
  status: 200,
  body: { id: CLERK_ORG_ID, name: NAME, slug: "acme-labs", private_metadata: {} },
};
const MEMBERSHIP_CREATED: ClerkBackendAnswer = { status: 200, body: { id: "orgmem_creator" } };

function membershipsPage(count: number): ClerkBackendAnswer {
  return { status: 200, body: { data: [], total_count: count } };
}

const createdRowSchema = z.object({ id: z.string(), created_by_user_id: z.string() });

let clerk: ClerkBackend;

async function postOrganization(
  headers: Record<string, string>,
  name: string,
  organizationId?: string
) {
  return app.request(
    "/v1/organizations",
    { method: "POST", headers, body: JSON.stringify({ name, organizationId }) },
    env
  );
}

async function signupHeaders(): Promise<Record<string, string>> {
  return clerkHeadersWithoutProject(
    await signTestClerkClaims({ sub: CLERK_USER_ID, email: EMAIL }, 300)
  );
}

async function createdRow() {
  return createdRowSchema.parse(
    await getDb(env).queryOne("SELECT id, created_by_user_id FROM organizations")
  );
}

async function storedState(organizationId: string) {
  const db = getDb(env);
  return {
    organizations: await db.queryMany(
      "SELECT id, name, status, created_by_user_id FROM organizations"
    ),
    mappings: await db.queryMany(
      "SELECT provider_org_id, organization_id FROM auth_organization_identities"
    ),
    memberships: await db.queryMany(
      "SELECT organization_id, user_id, role, status FROM organization_members"
    ),
    projectMembers: await db.queryMany(
      `SELECT p.organization_id, p.environment, pm.user_id
         FROM projects p LEFT JOIN project_members pm ON pm.project_id = p.id
        ORDER BY p.environment`
    ),
    audits: await readAuditActions(db, { type: "organization", id: organizationId }),
  };
}

function activeState(created: z.infer<typeof createdRowSchema>) {
  const creator = created.created_by_user_id;
  return {
    organizations: [{ id: created.id, name: NAME, status: "active", created_by_user_id: creator }],
    mappings: [{ provider_org_id: CLERK_ORG_ID, organization_id: created.id }],
    memberships: [
      { organization_id: created.id, user_id: creator, role: "admin", status: "active" },
    ],
    projectMembers: [
      { organization_id: created.id, environment: "production", user_id: creator },
      { organization_id: created.id, environment: "sandbox", user_id: creator },
    ],
    audits: ["create"],
  };
}

function createdResponse(organizationId: string) {
  return {
    data: {
      organization: {
        id: organizationId,
        name: NAME,
        slug: "acme-labs",
        tier: "enterprise",
        status: "active",
        settings: null,
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
      },
      clerkOrganizationId: CLERK_ORG_ID,
    },
    meta: { requestId: expect.any(String), timestamp: expect.any(String) },
  };
}

async function createActiveOrganization() {
  clerk.answer(FIRST_SIGN_IN, CLERK_ORGANIZATION, membershipsPage(0), MEMBERSHIP_CREATED);
  const response = await postOrganization(await signupHeaders(), NAME);
  return { response, created: await createdRow() };
}

describe("POST /v1/organizations", () => {
  beforeEach(async () => {
    await seedTestDatabase(env);
    await ensureTestClerkIssuer(env);
    clerk = stubClerkBackend(env);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await clearKVStores(env);
    env.CLERK_API_URL = undefined;
    env.CLERK_SECRET_KEY = undefined;
    env.SDP_ALLOW_PRODUCTION_PROJECTS = undefined;
    env.SDP_ALLOW_SANDBOX_PROJECTS = undefined;
  });

  it("creates a new person's organization in Clerk with no creator, then their admin membership and both projects, audited", async () => {
    const { response, created } = await createActiveOrganization();

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual(createdResponse(created.id));
    expect(clerk.requests).toEqual([
      { method: "GET", path: `/users/${CLERK_USER_ID}`, body: null },
      {
        method: "POST",
        path: "/organizations",
        body: { name: NAME, private_metadata: { sdpOrganizationId: created.id } },
      },
      { method: "GET", path: `${MEMBERSHIPS_PATH}?user_id=${CLERK_USER_ID}`, body: null },
      {
        method: "POST",
        path: MEMBERSHIPS_PATH,
        body: { user_id: CLERK_USER_ID, role: "org:member" },
      },
    ]);
    expect(await storedState(created.id)).toEqual(activeState(created));
  });

  it("creates only the sandbox project on a deployment that admits no production project", async () => {
    env.SDP_ALLOW_PRODUCTION_PROJECTS = "false";

    const { response, created } = await createActiveOrganization();

    expect(response.status).toBe(201);
    expect(await storedState(created.id)).toEqual({
      ...activeState(created),
      projectMembers: [
        {
          organization_id: created.id,
          environment: "sandbox",
          user_id: created.created_by_user_id,
        },
      ],
    });
  });

  it("creates only the production project on a mainnet-only deployment", async () => {
    env.SDP_ALLOW_SANDBOX_PROJECTS = "false";

    const { response, created } = await createActiveOrganization();

    expect(response.status).toBe(201);
    expect(await storedState(created.id)).toEqual({
      ...activeState(created),
      projectMembers: [
        {
          organization_id: created.id,
          environment: "production",
          user_id: created.created_by_user_id,
        },
      ],
    });
  });

  it("finishes a creation whose Clerk membership failed without creating the Clerk organization again", async () => {
    clerk.answer(FIRST_SIGN_IN, CLERK_ORGANIZATION, membershipsPage(0), {
      status: 500,
      body: { errors: [{ code: "internal_clerk_error" }] },
    });
    const failed = await postOrganization(await signupHeaders(), NAME);
    const created = await createdRow();

    expect(failed.status).toBe(500);
    expect(await storedState(created.id)).toEqual({
      organizations: [
        {
          id: created.id,
          name: NAME,
          status: "provisioning",
          created_by_user_id: created.created_by_user_id,
        },
      ],
      mappings: [{ provider_org_id: CLERK_ORG_ID, organization_id: created.id }],
      memberships: [],
      projectMembers: [],
      audits: [],
    });

    const requestsBefore = clerk.requests.length;
    clerk.answer(CLERK_ORGANIZATION_READ, membershipsPage(1));
    const retried = await postOrganization(await signupHeaders(), NAME);

    expect(retried.status).toBe(201);
    expect(await retried.json()).toEqual(createdResponse(created.id));
    expect(clerk.requests.slice(requestsBefore)).toEqual([
      { method: "GET", path: `/organizations/${CLERK_ORG_ID}`, body: null },
      { method: "GET", path: `${MEMBERSHIPS_PATH}?user_id=${CLERK_USER_ID}`, body: null },
    ]);
    expect(await storedState(created.id)).toEqual(activeState(created));
  });

  it("logs the creation once, from whichever of two concurrent retries activates it, and never on a finished retry", async () => {
    const loggedEvents = recordLoggedEvents(["sdp_api_organization_created"]);
    clerk.answer(FIRST_SIGN_IN, CLERK_ORGANIZATION, membershipsPage(0), {
      status: 500,
      body: { errors: [{ code: "internal_clerk_error" }] },
    });
    const headers = await signupHeaders();
    expect((await postOrganization(headers, NAME)).status).toBe(500);
    const created = await createdRow();
    clerk.answer(
      CLERK_ORGANIZATION_READ,
      CLERK_ORGANIZATION_READ,
      membershipsPage(1),
      membershipsPage(1)
    );
    const blocker = await holdTransaction(getDb(env), async (tx) => {
      await tx.execute("SELECT id FROM organizations WHERE id = ? FOR UPDATE", [created.id]);
    });

    const retrying = Promise.all([NAME, NAME].map((name) => postOrganization(headers, name)));
    await untilLockWaiters(getDb(env), { fragment: "FOR UPDATE", count: 2 });
    await blocker.commit();
    const retries = await retrying;
    clerk.answer(CLERK_ORGANIZATION_READ, membershipsPage(1));
    const finished = await postOrganization(headers, NAME);

    expect([...retries, finished].map((response) => response.status)).toEqual([201, 201, 201]);
    expect(loggedEvents()).toEqual([
      [
        "info",
        {
          event: "sdp_api_organization_created",
          organization_id: created.id,
          user_id: created.created_by_user_id,
        },
      ],
    ]);
  });

  it("returns a finished organization again on the same name, reading Clerk and writing nothing", async () => {
    const { created } = await createActiveOrganization();
    const before = await storedState(created.id);
    const requestsBefore = clerk.requests.length;
    clerk.answer(CLERK_ORGANIZATION_READ, membershipsPage(1));

    const again = await postOrganization(await signupHeaders(), NAME);

    expect(again.status).toBe(201);
    expect(await again.json()).toEqual(createdResponse(created.id));
    expect(clerk.requests.slice(requestsBefore)).toEqual([
      { method: "GET", path: `/organizations/${CLERK_ORG_ID}`, body: null },
      { method: "GET", path: `${MEMBERSHIPS_PATH}?user_id=${CLERK_USER_ID}`, body: null },
    ]);
    expect(await storedState(created.id)).toEqual(before);
  });

  it("restores the creator's Clerk membership when their Clerk user was linked after admission and Clerk lacks it", async () => {
    const { created } = await createActiveOrganization();
    // Admitted under an earlier Clerk account, since deleted.
    await getDb(env)
      .prepare(
        "UPDATE organization_members SET created_at = '2000-01-01T00:00:00.000Z' WHERE organization_id = ?"
      )
      .bind(created.id)
      .run();
    const before = await storedState(created.id);
    const requestsBefore = clerk.requests.length;
    clerk.answer(
      CLERK_ORGANIZATION_READ,
      membershipsPage(0),
      membershipsPage(0),
      MEMBERSHIP_CREATED
    );

    const again = await postOrganization(await signupHeaders(), NAME);

    expect(again.status).toBe(201);
    expect(await again.json()).toEqual(createdResponse(created.id));
    expect(clerk.requests.slice(requestsBefore)).toEqual([
      { method: "GET", path: `/organizations/${CLERK_ORG_ID}`, body: null },
      { method: "GET", path: `${MEMBERSHIPS_PATH}?user_id=${CLERK_USER_ID}`, body: null },
      { method: "GET", path: `${MEMBERSHIPS_PATH}?user_id=${CLERK_USER_ID}`, body: null },
      {
        method: "POST",
        path: MEMBERSHIPS_PATH,
        body: { user_id: CLERK_USER_ID, role: "org:member" },
      },
    ]);
    expect(await storedState(created.id)).toEqual(before);
  });

  it("restores a Clerk user once, and mirrors a later loss of that membership as an operator removal", async () => {
    const { created } = await createActiveOrganization();
    await getDb(env)
      .prepare(
        "UPDATE organization_members SET created_at = '2000-01-01T00:00:00.000Z' WHERE organization_id = ?"
      )
      .bind(created.id)
      .run();
    clerk.answer(
      CLERK_ORGANIZATION_READ,
      membershipsPage(0),
      membershipsPage(0),
      MEMBERSHIP_CREATED
    );
    expect((await postOrganization(await signupHeaders(), NAME)).status).toBe(201);

    clerk.answer(CLERK_ORGANIZATION_READ, membershipsPage(0), membershipsPage(0));
    const refused = await postOrganization(await signupHeaders(), NAME);

    expect(refused.status).toBe(409);
    expect(
      await getDb(env).queryMany(
        "SELECT status, clerk_membership_restored_to FROM organization_members WHERE organization_id = ?",
        [created.id]
      )
    ).toEqual([{ status: "removed", clerk_membership_restored_to: CLERK_USER_ID }]);
  });

  it("finishes a restoration another request claimed and has not confirmed, rather than reading it as a removal", async () => {
    const { created } = await createActiveOrganization();
    // Another request committed its claim and has not added the membership yet.
    await getDb(env)
      .prepare(
        `UPDATE organization_members
            SET created_at = '2000-01-01T00:00:00.000Z',
                clerk_membership_restored_to = ?,
                clerk_membership_restoration_status = 'claimed',
                clerk_membership_restoration_claimed_at = now()
          WHERE organization_id = ?`
      )
      .bind(CLERK_USER_ID, created.id)
      .run();
    clerk.answer(
      CLERK_ORGANIZATION_READ,
      membershipsPage(0),
      membershipsPage(0),
      MEMBERSHIP_CREATED
    );

    const again = await postOrganization(await signupHeaders(), NAME);

    expect(again.status).toBe(201);
    expect(clerk.requests.at(-1)).toEqual({
      method: "POST",
      path: MEMBERSHIPS_PATH,
      body: { user_id: CLERK_USER_ID, role: "org:member" },
    });
    expect(
      await getDb(env).queryMany(
        `SELECT status, clerk_membership_restored_to, clerk_membership_restoration_status
           FROM organization_members WHERE organization_id = ?`,
        [created.id]
      )
    ).toEqual([
      {
        status: "active",
        clerk_membership_restored_to: CLERK_USER_ID,
        clerk_membership_restoration_status: "confirmed",
      },
    ]);
  });

  it("records a restoration before Clerk is asked, and reads a gap left past the window as a removal", async () => {
    const { created } = await createActiveOrganization();
    await getDb(env)
      .prepare(
        "UPDATE organization_members SET created_at = '2000-01-01T00:00:00.000Z' WHERE organization_id = ?"
      )
      .bind(created.id)
      .run();
    clerk.answer(CLERK_ORGANIZATION_READ, membershipsPage(0), membershipsPage(0), {
      status: 500,
      body: { errors: [{ code: "internal_error" }] },
    });
    expect((await postOrganization(await signupHeaders(), NAME)).status).toBe(500);
    expect(
      await getDb(env).queryMany(
        `SELECT status, clerk_membership_restored_to, clerk_membership_restoration_status
           FROM organization_members WHERE organization_id = ?`,
        [created.id]
      )
    ).toEqual([
      {
        status: "active",
        clerk_membership_restored_to: CLERK_USER_ID,
        clerk_membership_restoration_status: "claimed",
      },
    ]);

    await getDb(env)
      .prepare(
        `UPDATE organization_members
            SET clerk_membership_restoration_claimed_at = now() - interval '10 minutes'
          WHERE organization_id = ?`
      )
      .bind(created.id)
      .run();
    clerk.answer(CLERK_ORGANIZATION_READ, membershipsPage(0), membershipsPage(0));
    const refused = await postOrganization(await signupHeaders(), NAME);

    expect(refused.status).toBe(409);
    expect(
      await getDb(env).queryMany(
        "SELECT status FROM organization_members WHERE organization_id = ?",
        [created.id]
      )
    ).toEqual([{ status: "removed" }]);
  });

  it("mirrors an operator's Clerk removal of the Clerk user SDP admitted instead of restoring it", async () => {
    const { created } = await createActiveOrganization();
    const requestsBefore = clerk.requests.length;
    clerk.answer(CLERK_ORGANIZATION_READ, membershipsPage(0), membershipsPage(0));

    const refused = await postOrganization(await signupHeaders(), NAME);

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      error: { code: "CONFLICT", message: "Your access to this organization was removed" },
    });
    expect(clerk.requests.slice(requestsBefore).map((request) => request.method)).toEqual([
      "GET",
      "GET",
      "GET",
    ]);
    expect(
      await getDb(env).queryMany(
        "SELECT status FROM organization_members WHERE organization_id = ?",
        [created.id]
      )
    ).toEqual([{ status: "removed" }]);
  });

  it("reopens the organization by id and never creates one in its place once Clerk deleted it", async () => {
    const { created } = await createActiveOrganization();
    clerk.answer(CLERK_ORGANIZATION_READ, membershipsPage(1));

    const reopened = await postOrganization(await signupHeaders(), NAME, created.id);

    expect(reopened.status).toBe(201);
    expect(await reopened.json()).toEqual(createdResponse(created.id));

    clerk.answer({ status: 404, body: { errors: [{ code: "resource_not_found" }] } });
    const gone = await postOrganization(await signupHeaders(), NAME, created.id);

    expect(gone.status).toBe(404);
    expect(await getDb(env).queryMany("SELECT id, status FROM organizations ORDER BY id")).toEqual([
      { id: created.id, status: "deleted" },
    ]);
  });

  it("refuses to reopen an organization the caller does not hold, reaching Clerk for nothing", async () => {
    await createActiveOrganization();
    const requestsBefore = clerk.requests.length;

    const refused = await postOrganization(await signupHeaders(), NAME, "org_someone_else");

    expect(refused.status).toBe(404);
    expect(clerk.requests.length).toBe(requestsBefore);
  });

  it("refuses another name with a conflict that names the organization, only checking Clerk still has it", async () => {
    const { created } = await createActiveOrganization();
    const before = await storedState(created.id);
    const requestsBefore = clerk.requests.length;
    clerk.answer(CLERK_ORGANIZATION_READ);

    const refused = await postOrganization(await signupHeaders(), "Second Labs");

    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      error: {
        code: "CONFLICT",
        message: "You have already created an organization",
        details: {
          reason: ORGANIZATION_ALREADY_CREATED_REASON,
          organizationName: NAME,
          organizationId: created.id,
        },
      },
      meta: { requestId: expect.any(String) },
    });
    expect(clerk.requests.slice(requestsBefore)).toEqual([
      { method: "GET", path: `/organizations/${CLERK_ORG_ID}`, body: null },
    ]);
    expect(await storedState(created.id)).toEqual(before);
  });

  it.each([
    { refused: "a suspended organization", removed: false },
    { refused: "a suspended organization its creator was removed from", removed: true },
  ])("refuses $refused with a conflict, reaching Clerk not at all", async ({ removed }) => {
    const { created } = await createActiveOrganization();
    const db = getDb(env);
    await db.execute("UPDATE organizations SET status = ? WHERE id = ?", [
      "suspended" satisfies OrganizationStatus,
      created.id,
    ]);
    if (removed) {
      await db.execute(
        "UPDATE organization_members SET status = 'removed' WHERE organization_id = ?",
        [created.id]
      );
    }
    const before = await storedState(created.id);
    const requestsBefore = clerk.requests.length;

    const refused = await postOrganization(await signupHeaders(), removed ? "Second Labs" : NAME);

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "CONFLICT" } });
    expect(clerk.requests.slice(requestsBefore)).toEqual([]);
    expect(await storedState(created.id)).toEqual(before);
  });

  it("lets a creator removed from their organization create another, releasing the first one's slot", async () => {
    const { created } = await createActiveOrganization();
    await getDb(env).execute(
      "UPDATE organization_members SET status = 'removed' WHERE organization_id = ?",
      [created.id]
    );
    const secondClerkOrgId = "org_clerk_second";
    clerk.answer(
      { status: 200, body: { id: secondClerkOrgId } },
      membershipsPage(0),
      MEMBERSHIP_CREATED
    );

    const second = await postOrganization(await signupHeaders(), "Second Labs");

    expect(second.status).toBe(201);
    const organizations = await getDb(env).queryMany(
      "SELECT id, name, status, created_by_user_id FROM organizations ORDER BY name"
    );
    expect(organizations).toEqual([
      { id: created.id, name: NAME, status: "active", created_by_user_id: null },
      {
        id: expect.not.stringMatching(created.id),
        name: "Second Labs",
        status: "active",
        created_by_user_id: created.created_by_user_id,
      },
    ]);
    expect(await second.json()).toMatchObject({
      data: { clerkOrganizationId: secondClerkOrgId },
    });
  });

  it("mirrors a Clerk organization deletion SDP never received, freeing the slot for a new organization", async () => {
    const { created } = await createActiveOrganization();
    const secondClerkOrgId = "org_clerk_second";
    clerk.answer(
      { status: 404, body: { errors: [{ code: "resource_not_found" }] } },
      { status: 200, body: { id: secondClerkOrgId } },
      membershipsPage(0),
      MEMBERSHIP_CREATED
    );
    const requestsBefore = clerk.requests.length;

    const second = await postOrganization(await signupHeaders(), "Second Labs");

    expect(second.status).toBe(201);
    expect(await second.json()).toMatchObject({ data: { clerkOrganizationId: secondClerkOrgId } });
    expect(clerk.requests[requestsBefore]).toEqual({
      method: "GET",
      path: `/organizations/${CLERK_ORG_ID}`,
      body: null,
    });
    const db = getDb(env);
    expect(
      await db.queryMany("SELECT name, status, created_by_user_id FROM organizations ORDER BY name")
    ).toEqual([
      { name: NAME, status: "deleted", created_by_user_id: created.created_by_user_id },
      { name: "Second Labs", status: "active", created_by_user_id: created.created_by_user_id },
    ]);
    expect(
      await db.queryMany("SELECT status FROM organization_members WHERE organization_id = ?", [
        created.id,
      ])
    ).toEqual([{ status: "removed" }]);
  });

  it("mirrors the deletion of a provisioning organization Clerk lost after its membership write failed", async () => {
    clerk.answer(FIRST_SIGN_IN, CLERK_ORGANIZATION, membershipsPage(0), {
      status: 500,
      body: { errors: [{ code: "internal_clerk_error" }] },
    });
    expect((await postOrganization(await signupHeaders(), NAME)).status).toBe(500);
    const created = await createdRow();
    const secondClerkOrgId = "org_clerk_second";
    clerk.answer(
      { status: 404, body: { errors: [{ code: "resource_not_found" }] } },
      { status: 200, body: { id: secondClerkOrgId } },
      membershipsPage(0),
      MEMBERSHIP_CREATED
    );

    const second = await postOrganization(await signupHeaders(), "Second Labs");

    expect(second.status).toBe(201);
    expect(await second.json()).toMatchObject({ data: { clerkOrganizationId: secondClerkOrgId } });
    expect(
      await getDb(env).queryMany(
        "SELECT name, status, created_by_user_id FROM organizations ORDER BY name"
      )
    ).toEqual([
      { name: NAME, status: "deleted", created_by_user_id: created.created_by_user_id },
      { name: "Second Labs", status: "active", created_by_user_id: created.created_by_user_id },
    ]);
  });

  it("deletes nothing when Clerk fails to answer whether it still has the organization", async () => {
    const { created } = await createActiveOrganization();
    const before = await storedState(created.id);
    clerk.answer({ status: 500, body: { errors: [{ code: "internal_clerk_error" }] } });

    const refused = await postOrganization(await signupHeaders(), "Second Labs");

    expect(refused.status).toBe(500);
    expect(await storedState(created.id)).toEqual(before);
  });

  it("mirrors an earlier Clerk user Clerk deleted without telling SDP before a new one signs up under the same email", async () => {
    const { created } = await createActiveOrganization();
    // Sent to the address after the old Clerk user was deleted: the person
    // signing in again under it must still be able to accept it.
    const inviteDb = getDb(env);
    await inviteDb.batch([
      inviteDb
        .prepare(
          `INSERT INTO organizations (id, name, slug, status) VALUES ('org_inviting', 'Inviting', 'inviting', 'active')`
        )
        .bind(),
      inviteDb
        .prepare(
          `INSERT INTO invitations (id, organization_id, email, role, invited_by, expires_at, status)
           VALUES ('inv_since_deletion', 'org_inviting', ?, 'member', ?, '2999-01-01T00:00:00.000Z', 'pending')`
        )
        .bind(EMAIL, created.created_by_user_id),
    ]);
    const newClerkUserId = "user_clerk_signed_up_again";
    const newClerkOrgId = "org_clerk_signed_up_again";
    clerk.answer(
      {
        status: 200,
        body: {
          id: newClerkUserId,
          primary_email_address_id: "idn_again",
          email_addresses: [
            { id: "idn_again", email_address: EMAIL, verification: { status: "verified" } },
          ],
        },
      },
      { status: 404, body: { errors: [{ code: "resource_not_found" }] } },
      { status: 200, body: { id: newClerkOrgId } },
      membershipsPage(0),
      MEMBERSHIP_CREATED
    );
    const requestsBefore = clerk.requests.length;

    const response = await postOrganization(
      clerkHeadersWithoutProject(
        await signTestClerkClaims({ sub: newClerkUserId, email: EMAIL }, 300)
      ),
      "Second Labs"
    );

    expect(response.status).toBe(201);
    expect(clerk.requests.slice(requestsBefore, requestsBefore + 2)).toEqual([
      { method: "GET", path: `/users/${newClerkUserId}`, body: null },
      { method: "GET", path: `/users/${CLERK_USER_ID}`, body: null },
    ]);
    const db = getDb(env);
    expect(
      await db.queryMany(
        "SELECT organization_id, user_id, status FROM organization_members WHERE organization_id = ?",
        [created.id]
      )
    ).toEqual([
      { organization_id: created.id, user_id: created.created_by_user_id, status: "removed" },
    ]);
    expect(
      await db.queryOne("SELECT email, status FROM users WHERE id = ?", [
        created.created_by_user_id,
      ])
    ).toEqual({ email: `deleted+${created.created_by_user_id}@users.invalid`, status: "deleted" });
    expect(
      await db.queryOne(
        `SELECT u.email FROM organizations o JOIN users u ON u.id = o.created_by_user_id
          WHERE o.name = 'Second Labs'`
      )
    ).toEqual({ email: EMAIL });
    expect(
      await db.queryOne("SELECT status FROM invitations WHERE id = 'inv_since_deletion'")
    ).toEqual({ status: "pending" });
  });

  it("rate-limits signup on the Clerk subject before writing the user or reaching Clerk", async () => {
    await seedRateLimit(
      env,
      `clerk:${CLERK_USER_ID}:organization-signup`,
      DASHBOARD_ACTOR_MAX_REQUESTS
    );

    const limited = await postOrganization(await signupHeaders(), NAME);

    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({
      error: {
        code: "RATE_LIMITED",
        message: expect.stringMatching(/^Rate limit exceeded\. Retry after \d+ seconds\.$/),
      },
      meta: { requestId: expect.any(String) },
    });
    expect(clerk.requests).toEqual([]);
    expect(await getDb(env).queryMany("SELECT id FROM users")).toEqual([]);
    expect(await getDb(env).queryMany("SELECT id FROM organizations")).toEqual([]);
  });

  it("creates the organization for a session whose active Clerk organization SDP never linked", async () => {
    clerk.answer(FIRST_SIGN_IN, CLERK_ORGANIZATION, membershipsPage(0), MEMBERSHIP_CREATED);
    const unlinked = await signTestClerkJwt({
      clerkUserId: CLERK_USER_ID,
      clerkOrgId: "org_clerk_unlinked",
      orgRole: "admin",
      orgSlug: "unlinked",
      email: EMAIL,
      expiresInSeconds: 300,
    });

    const response = await postOrganization(clerkHeadersWithoutProject(unlinked), NAME);
    const created = await createdRow();

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual(createdResponse(created.id));
    expect(await storedState(created.id)).toEqual(activeState(created));
  });

  it("refuses a session naming an organization SDP links and a request with none, reaching Clerk for neither", async () => {
    const db = getDb(env);
    await db.batch([
      db
        .prepare(
          `INSERT INTO organizations (id, name, slug, status) VALUES ('org_linked', 'Linked', 'linked', 'active')`
        )
        .bind(),
      db
        .prepare(
          `INSERT INTO auth_organization_identities (id, provider, provider_org_id, organization_id, slug)
           VALUES ('aoi_linked', 'clerk', 'org_clerk_already_active', 'org_linked', 'linked')`
        )
        .bind(),
    ]);
    const withOrganization = await signTestClerkJwt({
      clerkUserId: CLERK_USER_ID,
      clerkOrgId: "org_clerk_already_active",
      orgRole: "member",
      orgSlug: "linked",
      email: EMAIL,
      expiresInSeconds: 300,
    });

    const scoped = await postOrganization(clerkHeadersWithoutProject(withOrganization), NAME);
    const anonymous = await postOrganization({ "Content-Type": "application/json" }, NAME);

    expect(scoped.status).toBe(400);
    expect(await scoped.json()).toMatchObject({
      error: { code: "BAD_REQUEST", message: "Clear the active organization before creating one" },
    });
    expect(anonymous.status).toBe(401);
    expect(clerk.requests).toEqual([]);
    expect(await db.queryMany("SELECT id FROM organizations")).toEqual([{ id: "org_linked" }]);
    expect(await db.queryMany("SELECT id FROM users")).toEqual([]);
  });
});

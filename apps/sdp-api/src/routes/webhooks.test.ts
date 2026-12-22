import { createHmac } from "node:crypto";
import type { PaymentTransferStatus } from "@sdp/types/payments";
import { wellKnownMint } from "@sdp/types/well-known-tokens";
import type { ExecutionContext } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asTransactionalClient, getDb } from "@/db/client";
import { app } from "@/index";
import {
  linkClerkIdentity,
  lockClerkUser,
  pseudonymizeDeletedPerson,
} from "@/services/organization-membership.service";
import { DeletedOrganizationSecretsStore } from "@/services/stores/deleted-organization-secrets.store";
import { ALL_API_KEY_GRANTS } from "@/test/fixtures/api-keys";
import { testApiKey } from "@/test/helpers/api-keys";
import { readAuditActions } from "@/test/helpers/audit-logs";
import { stubClerkBackend } from "@/test/helpers/clerk-backend";
import { signSeededClerkMember } from "@/test/helpers/clerk-member";
import { env } from "@/test/helpers/env";
import { readInvitationStatus, seedInvitation } from "@/test/helpers/invitations";
import { organizationMember, seedOrganizationMembers } from "@/test/helpers/organization-members";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { seedApiKeyRow, seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";
import type { Env } from "@/types/env";

const WEBHOOK_SECRET = `whsec_${Buffer.from("test_clerk_webhook_secret_1234567890").toString("base64")}`;

async function simulateClerkWebhook(
  event: { type: string; data: Record<string, unknown> },
  requestEnv: Env = env,
  requestPath = "/webhooks/clerk"
) {
  const payload = JSON.stringify(event);
  const timestamp = Math.floor(Date.now() / 1000);
  const messageId = `msg_${crypto.randomUUID()}`;
  const key = Buffer.from(WEBHOOK_SECRET.slice("whsec_".length), "base64");
  const digest = createHmac("sha256", key)
    .update(`${messageId}.${timestamp}.${payload}`)
    .digest("base64");
  const signature = `v1,${digest}`;
  return app.request(
    requestPath,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "svix-id": messageId,
        "svix-timestamp": String(timestamp),
        "svix-signature": signature,
      },
      body: payload,
    },
    requestEnv
  );
}

const KNOWN_ORGANIZATION = { id: "org_webhook_known", slug: "webhook-known" };
const KNOWN_CLERK_ORG_ID = `clerk_org_${KNOWN_ORGANIZATION.id}`;
const KNOWN_ADMIN = organizationMember("webhook_known_admin", "admin");
const OUTSIDER = organizationMember("webhook_outsider", "member");
const OLD_CLERK_USER_ID = `clerk_user_${KNOWN_ADMIN.userId}`;
const NEW_CLERK_USER_ID = `clerk_user_${KNOWN_ADMIN.userId}_new`;

async function seedKnownOrganization(): Promise<void> {
  const db = getDb(env);
  await seedOrganizationMembers(db, { organization: KNOWN_ORGANIZATION, members: [KNOWN_ADMIN] });
  await seedOrganizationMembers(db, {
    organization: { id: "org_webhook_outsider", slug: "webhook-outsider" },
    members: [OUTSIDER],
  });
  await signSeededClerkMember(env, db, KNOWN_ADMIN.userId, KNOWN_ORGANIZATION.id);
  await signSeededClerkMember(env, db, OUTSIDER.userId, "org_webhook_outsider");
}

const STALE_ORGANIZATION_EVENT = {
  id: KNOWN_CLERK_ORG_ID,
  name: "Stale Org",
  slug: "stale-org",
  private_metadata: { sdp: { enableProductionProject: true } },
};

function knownOrganizationState() {
  return getDb(env).queryOne("SELECT name, slug, tier, settings FROM organizations WHERE id = ?", [
    KNOWN_ORGANIZATION.id,
  ]);
}

function knownOrganizationMemberships() {
  return getDb(env).queryMany(
    "SELECT user_id, role, status FROM organization_members WHERE organization_id = ? ORDER BY user_id",
    [KNOWN_ORGANIZATION.id]
  );
}

describe("Clerk webhooks", () => {
  beforeEach(async () => {
    await seedTestDatabase(env);
    env.CLERK_WEBHOOK_SECRET = WEBHOOK_SECRET;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    env.CLERK_WEBHOOK_SECRET = undefined;
    env.CLERK_API_URL = undefined;
    env.CLERK_SECRET_KEY = undefined;
    await clearKVStores(env);
  });
  it.each(["organization.created", "organization.updated"])(
    "%s syncs a known organization's entitlements from Clerk's current state, not the event, keeps SDP's name and slug, and creates nothing for one SDP never created",
    async (type) => {
      await seedKnownOrganization();
      const clerk = stubClerkBackend(env);
      clerk.answer({
        status: 200,
        body: {
          id: KNOWN_CLERK_ORG_ID,
          name: "Renamed Org",
          slug: "renamed-org",
          private_metadata: {},
        },
      });

      const known = await simulateClerkWebhook({ type, data: STALE_ORGANIZATION_EVENT });
      const unknown = await simulateClerkWebhook({
        type,
        data: { id: "org_clerk_webhook_unknown", name: "Stranger Org", slug: "stranger-org" },
      });

      expect([known.status, unknown.status]).toEqual([200, 200]);
      expect(clerk.requests).toEqual([
        { method: "GET", path: `/organizations/${KNOWN_CLERK_ORG_ID}`, body: null },
      ]);
      expect(await knownOrganizationState()).toEqual({
        name: KNOWN_ORGANIZATION.slug,
        slug: KNOWN_ORGANIZATION.slug,
        tier: "enterprise",
        settings: null,
      });
      expect(
        await getDb(env).queryMany(
          "SELECT id FROM auth_organization_identities WHERE provider_org_id = ? UNION ALL SELECT id FROM organizations WHERE slug = ?",
          ["org_clerk_webhook_unknown", "stranger-org"]
        )
      ).toEqual([]);
    }
  );
  it("audits a mainnet entitlement change once, so the organization's admins are emailed (HOO-2299)", async () => {
    await seedKnownOrganization();
    const clerk = stubClerkBackend(env);
    const enabled = {
      id: KNOWN_CLERK_ORG_ID,
      name: "Org",
      slug: "org",
      private_metadata: { sdp: { enableProductionProject: true } },
    };
    clerk.answer({ status: 200, body: enabled });
    clerk.answer({ status: 200, body: enabled });

    for (let delivery = 0; delivery < 2; delivery += 1) {
      const response = await simulateClerkWebhook({
        type: "organization.updated",
        data: STALE_ORGANIZATION_EVENT,
      });
      expect(response.status).toBe(200);
    }

    const entries = await getDb(env).queryMany<{ metadata: string }>(
      `SELECT metadata FROM audit_logs
        WHERE organization_id = ? AND action = 'update' AND resource_type = 'organization'`,
      [KNOWN_ORGANIZATION.id]
    );
    expect(entries.map((entry) => JSON.parse(entry.metadata))).toEqual([
      { event: "production_entitlement_changed", enabled: true, source: "clerk" },
    ]);
  });

  it("stores and audits the terms exemption when Clerk grants it, and again when it is removed", async () => {
    await seedKnownOrganization();
    const clerk = stubClerkBackend(env);
    const settings: unknown[] = [];
    for (const sdp of [{ termsAcceptanceExempt: true }, {}]) {
      clerk.answer({
        status: 200,
        body: { id: KNOWN_CLERK_ORG_ID, name: "Org", slug: "org", private_metadata: { sdp } },
      });
      const response = await simulateClerkWebhook({
        type: "organization.updated",
        data: STALE_ORGANIZATION_EVENT,
      });
      expect(response.status).toBe(200);
      settings.push((await knownOrganizationState())?.settings);
    }

    expect(settings).toEqual(['{"termsAcceptanceExempt":true}', null]);
    const entries = await getDb(env).queryMany<{ metadata: string }>(
      `SELECT metadata FROM audit_logs
        WHERE organization_id = ? AND action = 'update' AND resource_type = 'organization'
        ORDER BY created_at`,
      [KNOWN_ORGANIZATION.id]
    );
    expect(entries.map((entry) => JSON.parse(entry.metadata))).toEqual(
      [true, false].map((exempt) => ({
        event: "terms_acceptance_exemption_changed",
        enabled: exempt,
        termsAcceptanceExempt: exempt,
        source: "clerk",
      }))
    );
  });

  it("changes nothing when Clerk no longer has the organization an event names", async () => {
    await seedKnownOrganization();
    const before = await knownOrganizationState();
    const clerk = stubClerkBackend(env);
    clerk.answer({ status: 404, body: { errors: [{ code: "resource_not_found" }] } });

    const response = await simulateClerkWebhook({
      type: "organization.updated",
      data: STALE_ORGANIZATION_EVENT,
    });

    expect(response.status).toBe(200);
    expect(clerk.requests).toEqual([
      { method: "GET", path: `/organizations/${KNOWN_CLERK_ORG_ID}`, body: null },
    ]);
    expect(await knownOrganizationState()).toEqual(before);
  });
  it("does not store a production entitlement Clerk grants on a deployment that admits no production project", async () => {
    await seedKnownOrganization();
    const clerk = stubClerkBackend(env);
    clerk.answer({
      status: 200,
      body: {
        id: KNOWN_CLERK_ORG_ID,
        name: "Org",
        slug: "org",
        private_metadata: { sdp: { enableProductionProject: true } },
      },
    });

    const response = await simulateClerkWebhook(
      { type: "organization.updated", data: STALE_ORGANIZATION_EVENT },
      { ...env, SDP_ALLOW_PRODUCTION_PROJECTS: "false" }
    );

    expect(response.status).toBe(200);
    expect(await knownOrganizationState()).toMatchObject({ settings: null });
    expect(
      await readAuditActions(getDb(env), { type: "organization", id: KNOWN_ORGANIZATION.id })
    ).toEqual([]);
  });
  it.each(["organizationMembership.created", "organizationMembership.updated"])(
    "%s writes no membership",
    async (type) => {
      await seedKnownOrganization();
      const before = await knownOrganizationMemberships();

      for (const [clerkUserId, role] of [
        [`clerk_user_${KNOWN_ADMIN.userId}`, "org:member"],
        [`clerk_user_${OUTSIDER.userId}`, "org:admin"],
      ]) {
        const response = await simulateClerkWebhook({
          type,
          data: {
            id: `orgmem_${clerkUserId}`,
            organization: { id: KNOWN_CLERK_ORG_ID, name: KNOWN_ORGANIZATION.slug },
            role,
            public_user_data: { user_id: clerkUserId },
          },
        });
        expect(response.status).toBe(200);
      }

      expect(before).toEqual([{ user_id: KNOWN_ADMIN.userId, role: "admin", status: "active" }]);
      expect(await knownOrganizationMemberships()).toEqual(before);
    }
  );
  it.each([
    { totalCount: 1, clerkReads: 1, status: "active", auditActions: [] },
    { totalCount: 0, clerkReads: 2, status: "removed", auditActions: ["delete"] },
  ])(
    "organizationMembership.deleted leaves the membership $status when Clerk lists $totalCount",
    async ({ totalCount, clerkReads, status, auditActions }) => {
      await seedKnownOrganization();
      const clerk = stubClerkBackend(env);
      for (let read = 0; read < clerkReads; read += 1) {
        clerk.answer({ status: 200, body: { data: [], total_count: totalCount } });
      }
      const clerkUserId = `clerk_user_${KNOWN_ADMIN.userId}`;

      const response = await simulateClerkWebhook({
        type: "organizationMembership.deleted",
        data: {
          id: `orgmem_${clerkUserId}`,
          organization: { id: KNOWN_CLERK_ORG_ID, name: KNOWN_ORGANIZATION.slug },
          role: "org:admin",
          public_user_data: { user_id: clerkUserId },
        },
      });

      expect(response.status).toBe(200);
      expect(clerk.requests).toEqual(
        Array.from({ length: clerkReads }, () => ({
          method: "GET",
          path: `/organizations/${KNOWN_CLERK_ORG_ID}/memberships?user_id=${clerkUserId}`,
          body: null,
        }))
      );
      expect(await knownOrganizationMemberships()).toEqual([
        { user_id: KNOWN_ADMIN.userId, role: "admin", status },
      ]);
      expect(
        await readAuditActions(getDb(env), { type: "member", id: KNOWN_ADMIN.memberId })
      ).toEqual(auditActions);
    }
  );
  it.each([
    {
      type: "organizationMembership.deleted",
      data: {
        id: `orgmem_${OLD_CLERK_USER_ID}`,
        organization: { id: KNOWN_CLERK_ORG_ID, name: KNOWN_ORGANIZATION.slug },
        role: "org:admin",
        public_user_data: { user_id: OLD_CLERK_USER_ID },
      },
      clerkAnswers: [
        { clerkUserId: OLD_CLERK_USER_ID, totalCount: 0 },
        { clerkUserId: OLD_CLERK_USER_ID, totalCount: 0 },
        { clerkUserId: NEW_CLERK_USER_ID, totalCount: 1 },
      ],
    },
    {
      type: "user.deleted",
      data: { id: OLD_CLERK_USER_ID, object: "user", deleted: true },
      clerkAnswers: [{ clerkUserId: NEW_CLERK_USER_ID, totalCount: 1 }],
    },
  ])(
    "$type naming a person's old Clerk user keeps the membership their new Clerk user holds",
    async ({ type, data, clerkAnswers }) => {
      await seedKnownOrganization();
      await getDb(env).execute(
        `INSERT INTO auth_user_identities (id, provider, provider_user_id, user_id, email)
         VALUES (?, 'clerk', ?, ?, ?)`,
        ["aui_webhook_known_admin_new", NEW_CLERK_USER_ID, KNOWN_ADMIN.userId, KNOWN_ADMIN.email]
      );
      const clerk = stubClerkBackend(env);
      clerk.answer(
        ...clerkAnswers.map(({ totalCount }) => ({
          status: 200,
          body: { data: [], total_count: totalCount },
        }))
      );

      const response = await simulateClerkWebhook({ type, data });

      expect(response.status).toBe(200);
      expect(clerk.requests).toEqual(
        clerkAnswers.map(({ clerkUserId }) => ({
          method: "GET",
          path: `/organizations/${KNOWN_CLERK_ORG_ID}/memberships?user_id=${clerkUserId}`,
          body: null,
        }))
      );
      expect(await knownOrganizationMemberships()).toEqual([
        { user_id: KNOWN_ADMIN.userId, role: "admin", status: "active" },
      ]);
      expect(
        await readAuditActions(getDb(env), { type: "member", id: KNOWN_ADMIN.memberId })
      ).toEqual([]);
    }
  );
  it("user.deleted removes every membership of the linked user without asking Clerk", async () => {
    await seedKnownOrganization();
    await getDb(env).execute(
      `INSERT INTO organization_members (id, organization_id, user_id, role, status)
       VALUES (?, ?, ?, 'member', 'active')`,
      ["mem_webhook_known_admin_outsider", "org_webhook_outsider", KNOWN_ADMIN.userId]
    );
    const clerk = stubClerkBackend(env);

    const response = await simulateClerkWebhook({
      type: "user.deleted",
      data: { id: `clerk_user_${KNOWN_ADMIN.userId}`, object: "user", deleted: true },
    });

    expect(response.status).toBe(200);
    expect(clerk.requests).toEqual([]);
    expect(
      await getDb(env).queryMany(
        "SELECT organization_id, user_id, status FROM organization_members ORDER BY organization_id, user_id"
      )
    ).toEqual([
      { organization_id: KNOWN_ORGANIZATION.id, user_id: KNOWN_ADMIN.userId, status: "removed" },
      { organization_id: "org_webhook_outsider", user_id: KNOWN_ADMIN.userId, status: "removed" },
      { organization_id: "org_webhook_outsider", user_id: OUTSIDER.userId, status: "active" },
    ]);
  });
  it("user.deleted revokes and audits the linked user's pending invitation to an organization they never joined", async () => {
    await seedKnownOrganization();
    await seedInvitation(getDb(env), {
      id: "inv_webhook_deleted_invitee",
      organizationId: "org_webhook_outsider",
      email: KNOWN_ADMIN.email.toUpperCase(),
      role: "member",
      invitedBy: OUTSIDER.userId,
      status: "pending",
      expiresInDays: 7,
    });
    const clerk = stubClerkBackend(env);

    const response = await simulateClerkWebhook({
      type: "user.deleted",
      data: { id: `clerk_user_${KNOWN_ADMIN.userId}`, object: "user", deleted: true },
    });

    expect(response.status).toBe(200);
    expect(clerk.requests).toEqual([]);
    expect(await readInvitationStatus(getDb(env), "inv_webhook_deleted_invitee")).toBe("revoked");
    expect(
      await getDb(env).queryMany(
        "SELECT action, organization_id FROM audit_logs WHERE resource_type = 'invitation'"
      )
    ).toEqual([{ action: "revoke", organization_id: "org_webhook_outsider" }]);
  });
  it("user.deleted pseudonymizes the person and their past invitations, keeping their id (SA-7)", async () => {
    await seedKnownOrganization();
    await seedInvitation(getDb(env), {
      id: "inv_webhook_deleted_accepted",
      organizationId: KNOWN_ORGANIZATION.id,
      email: KNOWN_ADMIN.email,
      role: "admin",
      invitedBy: OUTSIDER.userId,
      status: "accepted",
      expiresInDays: 7,
    });
    stubClerkBackend(env);

    const deleted = { id: OLD_CLERK_USER_ID, object: "user", deleted: true };
    expect((await simulateClerkWebhook({ type: "user.deleted", data: deleted })).status).toBe(200);
    // A redelivery changes nothing further.
    expect((await simulateClerkWebhook({ type: "user.deleted", data: deleted })).status).toBe(200);

    const pseudonym = `deleted+${KNOWN_ADMIN.userId}@users.invalid`;
    expect(
      await getDb(env).queryOne("SELECT email, name, status FROM users WHERE id = ?", [
        KNOWN_ADMIN.userId,
      ])
    ).toEqual({ email: pseudonym, name: null, status: "deleted" });
    expect(
      await getDb(env).queryMany("SELECT email FROM auth_user_identities WHERE user_id = ?", [
        KNOWN_ADMIN.userId,
      ])
    ).toEqual([{ email: null }]);
    expect(
      await getDb(env).queryOne("SELECT email FROM invitations WHERE id = ?", [
        "inv_webhook_deleted_accepted",
      ])
    ).toEqual({ email: pseudonym });
  });

  it("user.deleted keeps the email of a person who signed up again under a new Clerk user", async () => {
    await seedKnownOrganization();
    await getDb(env).execute(
      `INSERT INTO auth_user_identities (id, provider, provider_user_id, user_id, email)
       VALUES (?, 'clerk', ?, ?, ?)`,
      ["aui_webhook_known_admin_new", NEW_CLERK_USER_ID, KNOWN_ADMIN.userId, KNOWN_ADMIN.email]
    );
    const clerk = stubClerkBackend(env);
    clerk.answer({ status: 200, body: { data: [], total_count: 1 } });

    const response = await simulateClerkWebhook({
      type: "user.deleted",
      data: { id: OLD_CLERK_USER_ID, object: "user", deleted: true },
    });

    expect(response.status).toBe(200);
    expect(
      await getDb(env).queryOne("SELECT email, status FROM users WHERE id = ?", [
        KNOWN_ADMIN.userId,
      ])
    ).toEqual({ email: KNOWN_ADMIN.email, status: "active" });
  });

  it("user.deleted pseudonymizes a person once their last linked Clerk user is deleted", async () => {
    await seedKnownOrganization();
    const newEmail = "known.admin.again@example.com";
    await getDb(env).execute(
      `INSERT INTO auth_user_identities (id, provider, provider_user_id, user_id, email)
       VALUES (?, 'clerk', ?, ?, ?)`,
      ["aui_webhook_known_admin_new", NEW_CLERK_USER_ID, KNOWN_ADMIN.userId, newEmail]
    );
    await seedInvitation(getDb(env), {
      id: "inv_webhook_old_address",
      organizationId: KNOWN_ORGANIZATION.id,
      email: KNOWN_ADMIN.email,
      role: "admin",
      invitedBy: OUTSIDER.userId,
      status: "accepted",
      expiresInDays: 7,
    });
    const clerk = stubClerkBackend(env);
    clerk.answer({ status: 200, body: { data: [], total_count: 1 } });

    for (const clerkUserId of [OLD_CLERK_USER_ID, NEW_CLERK_USER_ID]) {
      const response = await simulateClerkWebhook({
        type: "user.deleted",
        data: { id: clerkUserId, object: "user", deleted: true },
      });
      expect(response.status).toBe(200);
    }

    const pseudonym = `deleted+${KNOWN_ADMIN.userId}@users.invalid`;
    expect(
      await getDb(env).queryOne("SELECT email, status FROM users WHERE id = ?", [
        KNOWN_ADMIN.userId,
      ])
    ).toEqual({ email: pseudonym, status: "deleted" });
    expect(
      await getDb(env).queryMany(
        "SELECT provider, email FROM auth_user_identities WHERE user_id = ? ORDER BY id",
        [KNOWN_ADMIN.userId]
      )
    ).toEqual([
      { provider: "clerk_deleted", email: null },
      { provider: "clerk_deleted", email: null },
    ]);
    // An invitation to the first account's address, which only its tombstone still held.
    expect(
      await getDb(env).queryOne("SELECT email FROM invitations WHERE id = ?", [
        "inv_webhook_old_address",
      ])
    ).toEqual({ email: pseudonym });
  });

  it("ignores a late user.updated for a deleted Clerk user, restoring nothing", async () => {
    await seedKnownOrganization();
    stubClerkBackend(env);
    expect(
      (
        await simulateClerkWebhook({
          type: "user.deleted",
          data: { id: OLD_CLERK_USER_ID, object: "user", deleted: true },
        })
      ).status
    ).toBe(200);

    const late = await simulateClerkWebhook({
      type: "user.updated",
      data: {
        id: OLD_CLERK_USER_ID,
        first_name: "Restored",
        primary_email_address_id: "email_late",
        email_addresses: [
          {
            id: "email_late",
            email_address: KNOWN_ADMIN.email,
            verification: { status: "verified" },
          },
        ],
      },
    });

    expect(late.status).toBe(200);
    expect(
      await getDb(env).queryOne("SELECT email, name, status FROM users WHERE id = ?", [
        KNOWN_ADMIN.userId,
      ])
    ).toEqual({
      email: `deleted+${KNOWN_ADMIN.userId}@users.invalid`,
      name: null,
      status: "deleted",
    });
    expect(
      await getDb(env).queryOne("SELECT count(*)::int AS count FROM users WHERE email = ?", [
        KNOWN_ADMIN.email,
      ])
    ).toEqual({ count: 0 });
  });

  it("makes a user.updated that overlaps a deletion wait for it, then recreate nothing", async () => {
    await seedKnownOrganization();
    const pseudonym = `deleted+${KNOWN_ADMIN.userId}@users.invalid`;
    let commitDeletion = () => {};
    const deletionHeld = new Promise<void>((resolve) => {
      commitDeletion = resolve;
    });
    let deletionLocked = () => {};
    const locked = new Promise<void>((resolve) => {
      deletionLocked = resolve;
    });
    // A deletion in flight: it holds the Clerk user's lock and has written its tombstone.
    const deletion = getDb(env).transaction(async (tx) => {
      await lockClerkUser(tx, OLD_CLERK_USER_ID);
      await tx.execute("INSERT INTO clerk_deleted_users (clerk_user_id) VALUES (?)", [
        OLD_CLERK_USER_ID,
      ]);
      await tx.execute(
        `UPDATE auth_user_identities SET provider = 'clerk_deleted', email = NULL
          WHERE provider = 'clerk' AND provider_user_id = ?`,
        [OLD_CLERK_USER_ID]
      );
      await tx.execute("UPDATE users SET email = ?, name = NULL, status = 'deleted' WHERE id = ?", [
        pseudonym,
        KNOWN_ADMIN.userId,
      ]);
      deletionLocked();
      await deletionHeld;
    });
    await locked;
    let updateSettled = false;
    const update = simulateClerkWebhook({
      type: "user.updated",
      data: {
        id: OLD_CLERK_USER_ID,
        first_name: "Restored",
        primary_email_address_id: "email_overlap",
        email_addresses: [
          {
            id: "email_overlap",
            email_address: KNOWN_ADMIN.email,
            verification: { status: "verified" },
          },
        ],
      },
    }).finally(() => {
      updateSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const updateWaited = !updateSettled;
    // Released before any assertion, so a failure never leaves the lock held.
    commitDeletion();
    const [, answered] = await Promise.allSettled([deletion, update]);

    expect(updateWaited).toBe(true);
    expect(answered.status === "fulfilled" ? answered.value.status : answered.reason).toBe(200);
    expect(
      await getDb(env).queryOne("SELECT count(*)::int AS count FROM users WHERE email = ?", [
        KNOWN_ADMIN.email,
      ])
    ).toEqual({ count: 0 });
    expect(
      await getDb(env).queryMany(
        "SELECT provider FROM auth_user_identities WHERE provider_user_id = ?",
        [OLD_CLERK_USER_ID]
      )
    ).toEqual([{ provider: "clerk_deleted" }]);
  });

  // Regression: a deletion before SDP ever linked the person left no
  // tombstone, so a retried user.created stored their details.
  it("ignores a user.created that arrives after the Clerk user's deletion, even never linked", async () => {
    stubClerkBackend(env);
    const neverLinked = "clerk_user_never_linked";
    const deleted = await simulateClerkWebhook({
      type: "user.deleted",
      data: { id: neverLinked, object: "user", deleted: true },
    });
    expect(deleted.status).toBe(200);

    const created = await simulateClerkWebhook({
      type: "user.created",
      data: {
        id: neverLinked,
        first_name: "Late",
        primary_email_address_id: "email_late",
        email_addresses: [
          {
            id: "email_late",
            email_address: "never.linked@example.com",
            verification: { status: "verified" },
          },
        ],
      },
    });

    expect(created.status).toBe(200);
    expect(
      await getDb(env).queryOne("SELECT count(*)::int AS count FROM users WHERE email = ?", [
        "never.linked@example.com",
      ])
    ).toEqual({ count: 0 });
    expect(
      await getDb(env).queryOne(
        "SELECT count(*)::int AS count FROM auth_user_identities WHERE provider_user_id = ?",
        [neverLinked]
      )
    ).toEqual({ count: 0 });
  });

  // Regression: the deletion read the mapping before taking the lock, so
  // a mapping committed while it waited was never cleaned up.
  it("cleans up a person whose mapping commits while the user.deleted waits for the lock", async () => {
    stubClerkBackend(env);
    const clerkUserId = "clerk_user_mapping_in_flight";
    const email = "mapping.in.flight@example.com";
    let commitMapping = () => {};
    const mappingHeld = new Promise<void>((resolve) => {
      commitMapping = resolve;
    });
    let mappingLocked = () => {};
    const locked = new Promise<void>((resolve) => {
      mappingLocked = resolve;
    });
    // A user.created in flight: it holds the Clerk user's lock with its mapping written.
    const mapping = getDb(env).transaction(async (tx) => {
      await lockClerkUser(tx, clerkUserId);
      await tx.execute(
        "INSERT INTO users (id, email, name, email_verified, status) VALUES (?, ?, 'In Flight', 1, 'active')",
        ["usr_mapping_in_flight", email]
      );
      await tx.execute(
        `INSERT INTO auth_user_identities (id, provider, provider_user_id, user_id, email)
         VALUES (?, 'clerk', ?, ?, ?)`,
        ["aui_mapping_in_flight", clerkUserId, "usr_mapping_in_flight", email]
      );
      mappingLocked();
      await mappingHeld;
    });
    await locked;
    let deletionSettled = false;
    const deletion = simulateClerkWebhook({
      type: "user.deleted",
      data: { id: clerkUserId, object: "user", deleted: true },
    }).finally(() => {
      deletionSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const deletionWaited = !deletionSettled;
    // Released before any assertion, so a failure never leaves the lock held.
    commitMapping();
    const [, answered] = await Promise.allSettled([mapping, deletion]);

    expect(deletionWaited).toBe(true);
    expect(answered.status === "fulfilled" ? answered.value.status : answered.reason).toBe(200);
    expect(
      await getDb(env).queryOne("SELECT email, name, status FROM users WHERE id = ?", [
        "usr_mapping_in_flight",
      ])
    ).toEqual({
      email: "deleted+usr_mapping_in_flight@users.invalid",
      name: null,
      status: "deleted",
    });
  });

  // Regression: a new Clerk account read the person, then linked them
  // after the old account's deletion had cleared them.
  it("links a new Clerk account to a fresh person when a deletion of the old one commits first", async () => {
    await seedKnownOrganization();
    // Clerk no longer has the old account, which the new one's sign-up checks first.
    stubClerkBackend(env).answer({
      status: 404,
      body: { errors: [{ code: "resource_not_found" }] },
    });
    const pseudonym = `deleted+${KNOWN_ADMIN.userId}@users.invalid`;
    let commitDeletion = () => {};
    const deletionHeld = new Promise<void>((resolve) => {
      commitDeletion = resolve;
    });
    let deletionLocked = () => {};
    const locked = new Promise<void>((resolve) => {
      deletionLocked = resolve;
    });
    // The old account's deletion in flight: it holds the person's row, already cleared.
    const deletion = getDb(env).transaction(async (tx) => {
      await lockClerkUser(tx, OLD_CLERK_USER_ID);
      await tx.execute("SELECT id FROM users WHERE id = ? FOR UPDATE", [KNOWN_ADMIN.userId]);
      await tx.execute("UPDATE users SET email = ?, name = NULL, status = 'deleted' WHERE id = ?", [
        pseudonym,
        KNOWN_ADMIN.userId,
      ]);
      deletionLocked();
      await deletionHeld;
    });
    await locked;
    let signupSettled = false;
    const signup = simulateClerkWebhook({
      type: "user.created",
      data: {
        id: NEW_CLERK_USER_ID,
        primary_email_address_id: "email_signup",
        email_addresses: [
          {
            id: "email_signup",
            email_address: KNOWN_ADMIN.email,
            verification: { status: "verified" },
          },
        ],
      },
    }).finally(() => {
      signupSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const signupWaited = !signupSettled;
    // Released before any assertion, so a failure never leaves the row lock held.
    commitDeletion();
    const [, answered] = await Promise.allSettled([deletion, signup]);

    expect(signupWaited).toBe(true);
    expect(answered.status === "fulfilled" ? answered.value.status : answered.reason).toBe(200);
    const linked = await getDb(env).queryOne<{ user_id: string }>(
      "SELECT user_id FROM auth_user_identities WHERE provider = 'clerk' AND provider_user_id = ?",
      [NEW_CLERK_USER_ID]
    );
    expect(linked?.user_id).toBeDefined();
    expect(linked?.user_id).not.toBe(KNOWN_ADMIN.userId);
    expect(
      await getDb(env).queryOne("SELECT email, status FROM users WHERE id = ?", [
        KNOWN_ADMIN.userId,
      ])
    ).toEqual({ email: pseudonym, status: "deleted" });
  });

  // Regression: sign-in wrote the mapping without the deletion's lock or check.
  it.each([
    { case: "Clerk deleted without a user.deleted reaching SDP", oldExists: false },
    { case: "Clerk still has", oldExists: true },
  ])(
    "user.created for a new Clerk user first checks an earlier one $case",
    async ({ oldExists }) => {
      await seedKnownOrganization();
      const clerk = stubClerkBackend(env);
      clerk.answer(
        oldExists
          ? { status: 200, body: { id: OLD_CLERK_USER_ID } }
          : { status: 404, body: { errors: [{ code: "resource_not_found" }] } }
      );

      const response = await simulateClerkWebhook({
        type: "user.created",
        data: {
          id: NEW_CLERK_USER_ID,
          primary_email_address_id: "email_signup",
          email_addresses: [
            {
              id: "email_signup",
              email_address: KNOWN_ADMIN.email,
              verification: { status: "verified" },
            },
          ],
        },
      });

      expect(response.status).toBe(200);
      expect(clerk.requests).toEqual([
        { method: "GET", path: `/users/${OLD_CLERK_USER_ID}`, body: null },
      ]);
      const linked = await getDb(env).queryOne<{ user_id: string }>(
        "SELECT user_id FROM auth_user_identities WHERE provider = 'clerk' AND provider_user_id = ?",
        [NEW_CLERK_USER_ID]
      );
      const adminMembership = (await knownOrganizationMemberships()).find(
        (membership) => membership.user_id === KNOWN_ADMIN.userId
      );
      if (oldExists) {
        expect(linked?.user_id).toBe(KNOWN_ADMIN.userId);
        expect(adminMembership).toMatchObject({ status: "active" });
      } else {
        expect(linked?.user_id).toBeDefined();
        expect(linked?.user_id).not.toBe(KNOWN_ADMIN.userId);
        expect(adminMembership).toMatchObject({ status: "removed" });
        expect(
          await getDb(env).queryOne("SELECT email, status FROM users WHERE id = ?", [
            KNOWN_ADMIN.userId,
          ])
        ).toEqual({ email: `deleted+${KNOWN_ADMIN.userId}@users.invalid`, status: "deleted" });
      }
    }
  );

  it("refuses to link a Clerk user Clerk deleted, as a sign-in that raced its deletion would", async () => {
    await getDb(env).execute("INSERT INTO clerk_deleted_users (clerk_user_id) VALUES (?)", [
      "clerk_user_deleted_before_signin",
    ]);

    expect(
      await linkClerkIdentity(getDb(env), {
        clerkUserId: "clerk_user_deleted_before_signin",
        email: "deleted.before.signin@example.com",
      })
    ).toBeNull();
    expect(
      await getDb(env).queryOne("SELECT count(*)::int AS count FROM users WHERE email = ?", [
        "deleted.before.signin@example.com",
      ])
    ).toEqual({ count: 0 });
  });

  it("rolls the whole pseudonymization back when one of its writes fails", async () => {
    await seedKnownOrganization();
    await seedInvitation(getDb(env), {
      id: "inv_webhook_rollback",
      organizationId: KNOWN_ORGANIZATION.id,
      email: KNOWN_ADMIN.email,
      role: "admin",
      invitedBy: OUTSIDER.userId,
      status: "accepted",
      expiresInDays: 7,
    });
    const personRows = async () => ({
      user: await getDb(env).queryOne("SELECT email, name, status FROM users WHERE id = ?", [
        KNOWN_ADMIN.userId,
      ]),
      identities: await getDb(env).queryMany(
        "SELECT provider, email FROM auth_user_identities WHERE user_id = ?",
        [KNOWN_ADMIN.userId]
      ),
      invitation: await getDb(env).queryOne("SELECT email FROM invitations WHERE id = ?", [
        "inv_webhook_rollback",
      ]),
    });
    const seeded = await personRows();

    await expect(
      getDb(env).transaction(async (tx) => {
        // The failing transaction also removes this test-only trigger.
        await tx.execute(`CREATE FUNCTION refuse_user_pseudonym() RETURNS trigger
          LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'pseudonym refused'; END $$`);
        await tx.execute(`CREATE TRIGGER refuse_user_pseudonym
          BEFORE UPDATE ON users FOR EACH ROW
          WHEN (NEW.status = 'deleted') EXECUTE FUNCTION refuse_user_pseudonym()`);
        await pseudonymizeDeletedPerson(asTransactionalClient(tx), {
          userId: KNOWN_ADMIN.userId,
          deletedClerkUserId: OLD_CLERK_USER_ID,
        });
      })
    ).rejects.toThrow("pseudonym refused");

    expect(await personRows()).toEqual(seeded);
  });

  it("user.deleted naming no user is refused", async () => {
    const response = await simulateClerkWebhook({ type: "user.deleted", data: {} });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: "BAD_REQUEST", message: "user.deleted event names no user" },
      meta: { requestId: expect.any(String) },
    });
  });
  it("still serves the legacy /webhooks/clerk/link-orgs path endpoints registered before the rename", async () => {
    const response = await simulateClerkWebhook(
      { type: "user.deleted", data: {} },
      env,
      "/webhooks/clerk/link-orgs"
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: "BAD_REQUEST", message: "user.deleted event names no user" },
      meta: { requestId: expect.any(String) },
    });
  });
  it("refuses a bad signature without saying why", async () => {
    const response = await app.request(
      "/webhooks/clerk",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "svix-id": `msg_${crypto.randomUUID()}`,
          "svix-timestamp": String(Math.floor(Date.now() / 1000)),
          "svix-signature": "v1,bm90LWEtcmVhbC1zaWduYXR1cmU=",
        },
        body: JSON.stringify({ type: "user.deleted", data: {} }),
      },
      env
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { code: "UNAUTHORIZED", message: "Invalid webhook signature" },
      meta: { requestId: expect.any(String) },
    });
  });
  it("answers a missing signing secret with a bare internal error", async () => {
    env.CLERK_WEBHOOK_SECRET = undefined;
    const response = await simulateClerkWebhook({ type: "user.deleted", data: {} });

    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error.code).toBe("INTERNAL_ERROR");
    expect(JSON.stringify(body)).not.toContain("CLERK_WEBHOOK_SECRET");
  });
  it("refuses the organization's API keys once Clerk deletes it", async () => {
    const clerkOrgId = "org_clerk_webhook_cache_invalidation";
    const orgId = "org_webhook_cache_invalidation";
    const projectId = "prj_webhook_cache_invalidation";
    const userId = "usr_webhook_cache_invalidation";
    const key = testApiKey("key_webhook_cache_invalidation");
    const db = getDb(env);
    await db.batch([
      db
        .prepare(
          "INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, 'Cache Invalidation Org', ?, 'individual', 'active')"
        )
        .bind(orgId, orgId),
      db
        .prepare(`INSERT INTO auth_organization_identities (id, provider, provider_org_id, organization_id, slug)
           VALUES (?, 'clerk', ?, ?, ?)`)
        .bind(`aoi_${orgId}`, clerkOrgId, orgId, orgId),
      db
        .prepare(
          "INSERT INTO users (id, email, email_verified, status) VALUES (?, 'webhook-cache@example.com', 1, 'active')"
        )
        .bind(userId),
    ]);
    await seedDefaultProjects(db, {
      organizationId: orgId,
      createdBy: userId,
      members: [],
      ids: { sandbox: projectId, production: `${projectId}_production` },
    });
    await seedApiKeyRow(env, key, {
      id: key.id,
      organizationId: orgId,
      projectId,
      grants: ALL_API_KEY_GRANTS,
      environment: "sandbox",
      allowedIps: null,
      status: "active",
      expiresAt: null,
      rotationDeadline: null,
    });
    const authedRequest = () =>
      app.request("/v1/integrations", { headers: { Authorization: `Bearer ${key.raw}` } }, env);
    expect((await authedRequest()).status).toBe(200);
    const res = await simulateClerkWebhook({
      type: "organization.deleted",
      data: { id: clerkOrgId, object: "organization", deleted: true },
    });
    expect(res.status).toBe(200);
    expect((await authedRequest()).status).toBe(401);
  });
  it("keeps Clerk identity email aligned with the local user when a new email is taken", async () => {
    await getDb(env).batch([
      getDb(env)
        .prepare("INSERT INTO users (id, email, email_verified, status) VALUES (?, ?, 1, 'active')")
        .bind("usr_clerk_existing", "old@example.com"),
      getDb(env)
        .prepare("INSERT INTO users (id, email, email_verified, status) VALUES (?, ?, 1, 'active')")
        .bind("usr_email_owner", "taken@example.com"),
      getDb(env)
        .prepare(`INSERT INTO auth_user_identities (id, provider, provider_user_id, user_id, email)
           VALUES (?, 'clerk', ?, ?, ?)`)
        .bind("aui_existing", "user_clerk_existing", "usr_clerk_existing", "old@example.com"),
    ]);
    const updated = await simulateClerkWebhook({
      type: "user.updated",
      data: {
        id: "user_clerk_existing",
        primary_email_address_id: "email_taken",
        email_addresses: [
          {
            id: "email_taken",
            email_address: "taken@example.com",
            verification: { status: "verified" },
          },
        ],
      },
    });
    expect(updated.status).toBe(200);
    const identity = await getDb(env)
      .prepare(`SELECT u.email AS user_email, aui.email AS identity_email
         FROM auth_user_identities aui
         JOIN users u ON u.id = aui.user_id
         WHERE aui.provider = 'clerk' AND aui.provider_user_id = ?`)
      .bind("user_clerk_existing")
      .first<{
        user_email: string;
        identity_email: string;
      }>();
    expect(identity).toEqual({
      user_email: "old@example.com",
      identity_email: "old@example.com",
    });
  });
  it("does not link an unverified Clerk email to an existing local user", async () => {
    await getDb(env)
      .prepare("INSERT INTO users (id, email, email_verified, status) VALUES (?, ?, 1, 'active')")
      .bind("usr_verified_email_owner", "victim@example.com")
      .run();
    const created = await simulateClerkWebhook({
      type: "user.created",
      data: {
        id: "user_unverified_collision",
        primary_email_address_id: "email_unverified_collision",
        email_addresses: [
          {
            id: "email_unverified_collision",
            email_address: "victim@example.com",
            verification: { status: "unverified" },
          },
        ],
      },
    });
    expect(created.status).toBe(200);
    const identity = await getDb(env)
      .prepare(`SELECT user_id
         FROM auth_user_identities
         WHERE provider = 'clerk' AND provider_user_id = ?`)
      .bind("user_unverified_collision")
      .first<{
        user_id: string;
      }>();
    expect(identity).toBeNull();
    const verified = await simulateClerkWebhook({
      type: "user.updated",
      data: {
        id: "user_unverified_collision",
        primary_email_address_id: "email_unverified_collision",
        email_addresses: [
          {
            id: "email_unverified_collision",
            email_address: "victim@example.com",
            verification: { status: "verified" },
          },
        ],
      },
    });
    expect(verified.status).toBe(200);
    const verifiedIdentity = await getDb(env)
      .prepare(`SELECT user_id
         FROM auth_user_identities
         WHERE provider = 'clerk' AND provider_user_id = ?`)
      .bind("user_unverified_collision")
      .first<{
        user_id: string;
      }>();
    expect(required(verifiedIdentity).user_id).toBe("usr_verified_email_owner");
  });
  it("revokes pending invitations and ends memberships when Clerk deletes a known organization", async () => {
    await seedKnownOrganization();
    await seedInvitation(getDb(env), {
      id: "inv_webhook_known_pending",
      organizationId: KNOWN_ORGANIZATION.id,
      email: "pending@example.com",
      role: "member",
      invitedBy: KNOWN_ADMIN.userId,
      status: "pending",
      expiresInDays: 7,
    });

    const response = await simulateClerkWebhook({
      type: "organization.deleted",
      data: { id: KNOWN_CLERK_ORG_ID, object: "organization", deleted: true },
    });

    expect(response.status).toBe(200);
    expect(await readInvitationStatus(getDb(env), "inv_webhook_known_pending")).toBe("revoked");
    expect(
      await getDb(env).queryOne("SELECT status FROM organizations WHERE id = ?", [
        KNOWN_ORGANIZATION.id,
      ])
    ).toEqual({ status: "deleted" });
    expect(await knownOrganizationMemberships()).toEqual([
      { user_id: KNOWN_ADMIN.userId, role: "admin", status: "removed" },
    ]);
  });
  it("acknowledges a deletion whose secret retirement fails, leaving it to the sweep", async () => {
    await seedKnownOrganization();
    const retire = vi
      .spyOn(DeletedOrganizationSecretsStore.prototype, "retire")
      .mockRejectedValue(new Error("retirement unavailable"));

    const response = await simulateClerkWebhook({
      type: "organization.deleted",
      data: { id: KNOWN_CLERK_ORG_ID, object: "organization", deleted: true },
    });

    expect(response.status).toBe(200);
    expect(retire).toHaveBeenCalledWith(KNOWN_ORGANIZATION.id);
    expect(
      await getDb(env).queryOne(
        "SELECT status, deleted_at IS NOT NULL AS recorded FROM organizations WHERE id = ?",
        [KNOWN_ORGANIZATION.id]
      )
    ).toEqual({ status: "deleted", recorded: true });
  });
});

describe("MoonPay ramp webhook", () => {
  const ORG_ID = "org_moonpay_webhook";
  const PROJECT_ID = "prj_moonpay_webhook";
  const USER_ID = "usr_moonpay_webhook";
  const TRANSFER_ID = "xfr_moonpay_webhook";
  const MOONPAY_TRANSACTION_ID = "0a5bb889-9afb-4b8d-835b-9b9855d67509";
  const MOONPAY_WEBHOOK_KEY = "wk_test_moonpay_webhook";
  const COUNTERPARTY_ID = "cpty_moonpay_webhook";
  const MOONPAY_CUSTOMER_ID = "6e9fd8db-98e4-46f4-bd6e-6a3c30fdda19";
  const SOL_MINT = required(wellKnownMint("SOL", "devnet"));
  function moonpaySignatureHeader(
    body: string,
    timestampSeconds: number,
    options: {
      key: string;
    }
  ) {
    const { key } = options;
    const s = createHmac("sha256", key).update(`${timestampSeconds}.${body}`).digest("hex");
    return `t=${timestampSeconds},s=${s}`;
  }
  async function sendMoonpayWebhook(payload: unknown) {
    const body = JSON.stringify(payload);
    const header = moonpaySignatureHeader(body, Math.floor(Date.now() / 1000), {
      key: MOONPAY_WEBHOOK_KEY,
    });
    const background: Promise<unknown>[] = [];
    const executionCtx: ExecutionContext = {
      waitUntil(promise) {
        background.push(promise);
      },
      passThroughOnException() {},
      props: {},
    };
    const res = await app.request(
      "/webhooks/payments/ramps/sandbox/moonpay",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Moonpay-Signature-V2": header },
        body,
      },
      env,
      executionCtx
    );
    await Promise.allSettled(background);
    return res;
  }
  async function seedMoonpayOnrampTransfer() {
    await getDb(env)
      .prepare("INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, ?, ?)")
      .bind(ORG_ID, "MoonPay Webhook Org", "moonpay-webhook-org", "enterprise", "active")
      .run();
    await getDb(env)
      .prepare("INSERT INTO users (id, email, email_verified, status) VALUES (?, ?, ?, ?)")
      .bind(USER_ID, "moonpay-webhook-user@example.com", 1, "active")
      .run();
    await seedDefaultProjects(getDb(env), {
      organizationId: ORG_ID,
      createdBy: USER_ID,
      members: [],
      ids: { sandbox: PROJECT_ID, production: `${PROJECT_ID}_production` },
    });
    await getDb(env)
      .prepare(`INSERT INTO counterparties (
           id, organization_id, project_id, entity_type, display_name, status, created_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .bind(COUNTERPARTY_ID, ORG_ID, PROJECT_ID, "individual", "MoonPay Buyer", "active", USER_ID)
      .run();
    await getDb(env)
      .prepare(`INSERT INTO payment_transfers (
           id, organization_id, project_id, wallet_id, counterparty_id, source_address,
           destination_address, token, amount, memo, type, direction, status, provider,
           provider_reference, delivery_mode, fiat_currency, fiat_amount, provider_data,
           signature, serialized_tx, initiated_by_key_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(
        TRANSFER_ID,
        ORG_ID,
        PROJECT_ID,
        "wallet_moonpay_webhook",
        COUNTERPARTY_ID,
        null,
        "DestinationSolanaWallet111111111111111111111111",
        SOL_MINT,
        null,
        null,
        "onramp",
        "inbound",
        "awaiting_payment",
        "moonpay",
        null,
        null,
        "USD",
        "47.73",
        {},
        null,
        null,
        null,
        "2026-06-18T00:00:00.000Z",
        "2026-06-18T00:00:00.000Z"
      )
      .run();
  }
  beforeEach(async () => {
    await seedTestDatabase(env);
    env.MOONPAY_SANDBOX_WEBHOOK_SECRET = MOONPAY_WEBHOOK_KEY;
    await seedMoonpayOnrampTransfer();
  });
  afterEach(async () => {
    env.MOONPAY_SANDBOX_WEBHOOK_SECRET = undefined;
  });
  const completedPayload = {
    type: "transaction_updated",
    externalCustomerId: "MOONPAY-ONRAMP-0001",
    data: {
      id: MOONPAY_TRANSACTION_ID,
      status: "completed",
      updatedAt: "2026-06-18T11:00:00.000Z",
      customerId: MOONPAY_CUSTOMER_ID,
      externalTransactionId: TRANSFER_ID,
      failureReason: null,
      baseCurrencyAmount: 47.73,
      quoteCurrencyAmount: 0.649,
      feeAmount: 2,
      extraFeeAmount: 0,
      networkFeeAmount: 0.27,
      areFeesIncluded: true,
      usdRate: 1,
      walletAddress: "WebhookDestinationSolanaWallet111111111111111111",
      cryptoTransactionId: "t11paHKpm79qTHVgSQ4rr9PAqE7ZT87MWpi1f5Nim8XzPyc7aPux",
      baseCurrency: { code: "usd" },
      currency: { code: "sol" },
    },
  };
  it("records provider economics without replacing quoted terms or claiming completion", async () => {
    const res = await sendMoonpayWebhook(completedPayload);
    expect(res.status).toBe(200);
    const transfer = await getDb(env)
      .prepare(`SELECT status, amount, destination_address, signature, provider_reference, provider_data
         FROM payment_transfers WHERE id = ?`)
      .bind(TRANSFER_ID)
      .first<{
        status: string;
        amount: string | null;
        destination_address: string | null;
        signature: string | null;
        provider_reference: string | null;
        provider_data: {
          settlement?: Record<string, unknown>;
        };
      }>();
    expect(required(transfer).status).toBe("settling");
    expect(required(transfer).amount).toBeNull();
    expect(required(transfer).provider_reference).toBe(MOONPAY_TRANSACTION_ID);
    expect(required(transfer).destination_address).toBe(
      "DestinationSolanaWallet111111111111111111111111"
    );
    expect(required(transfer).signature).toBe(
      "t11paHKpm79qTHVgSQ4rr9PAqE7ZT87MWpi1f5Nim8XzPyc7aPux"
    );
    expect(required(transfer).provider_data.settlement).toMatchObject({
      provider: "moonpay",
      status: "completed",
      baseCurrencyCode: "USD",
      baseCurrencyAmount: 47.73,
      quoteCurrencyCode: "SOL",
      quoteCurrencyAmount: 0.649,
      feeAmount: 2,
      networkFeeAmount: 0.27,
    });
  });
  async function readMoonpayTransferStatus(): Promise<PaymentTransferStatus> {
    const row = await getDb(env)
      .prepare("SELECT status FROM payment_transfers WHERE id = ?")
      .bind(TRANSFER_ID)
      .first<{ status: PaymentTransferStatus }>();
    return required(row).status;
  }
  it("refuses a completed transaction that does not name its crypto", async () => {
    const { currency: _currency, ...withoutCrypto } = completedPayload.data;
    const res = await sendMoonpayWebhook({ ...completedPayload, data: withoutCrypto });
    expect(res.status).toBe(200);
    expect(await readMoonpayTransferStatus()).toBe("awaiting_payment");
    const row = await getDb(env)
      .prepare("SELECT status, apply_outcome FROM ramp_webhook_events WHERE provider = 'moonpay'")
      .first<{ status: string; apply_outcome: string }>();
    expect(row).toEqual({ status: "discharged", apply_outcome: "discarded" });
  });
  it("does not complete a transfer when MoonPay delivered another crypto", async () => {
    const res = await sendMoonpayWebhook({
      ...completedPayload,
      data: { ...completedPayload.data, currency: { code: "usdc_sol" } },
    });
    expect(res.status).toBe(200);
    expect(await readMoonpayTransferStatus()).toBe("awaiting_payment");
  });
  it("refuses a completed sale that does not name its crypto", async () => {
    const res = await sendMoonpayWebhook({
      type: "sell_transaction_updated",
      data: {
        id: "cca8ef45-4aac-4a91-851a-02ff991eeef9",
        status: "completed",
        updatedAt: "2026-06-18T11:00:00.000Z",
        externalTransactionId: TRANSFER_ID,
        quoteCurrencyAmount: 16.31,
      },
    });
    expect(res.status).toBe(200);
    expect(await readMoonpayTransferStatus()).toBe("awaiting_payment");
    const row = await getDb(env)
      .prepare("SELECT status, apply_outcome FROM ramp_webhook_events WHERE provider = 'moonpay'")
      .first<{ status: string; apply_outcome: string }>();
    expect(row).toEqual({ status: "discharged", apply_outcome: "discarded" });
  });
  it("does not complete a sale of another crypto", async () => {
    await getDb(env)
      .prepare(`UPDATE payment_transfers SET type = 'offramp', direction = 'outbound' WHERE id = ?`)
      .bind(TRANSFER_ID)
      .run();
    const res = await sendMoonpayWebhook({
      type: "sell_transaction_updated",
      data: {
        id: "cca8ef45-4aac-4a91-851a-02ff991eeef9",
        status: "completed",
        updatedAt: "2026-06-18T11:00:00.000Z",
        customerId: MOONPAY_CUSTOMER_ID,
        externalTransactionId: TRANSFER_ID,
        baseCurrencyAmount: 0.2,
        quoteCurrencyAmount: 16.31,
        baseCurrency: { code: "usdc_sol" },
      },
    });
    expect(res.status).toBe(200);
    expect(await readMoonpayTransferStatus()).toBe("awaiting_payment");
  });
  it("records a completed sell deposit on the correlated SDP transfer", async () => {
    const sourceAddress = "WebhookSourceSolanaWallet111111111111111111111";
    const destinationAddress = "WebhookMoonPayDepositWallet1111111111111111111";
    const providerSignature =
      "4gYf6JwRXvV9LhJqR6CjvhgpqpNrp41cYwHC1PJNBJdk6FHaaBxTkZQHUnwNi1trGf31FyHg6pQJfUmK4D3kVQnG";
    const submittedSignature =
      "TestDepos1tS1gnature11111111111111111111111111111111111111111111111111111111111111111111";
    const moonpayTransactionId = "cca8ef45-4aac-4a91-851a-02ff991eeef9";
    await getDb(env)
      .prepare(`UPDATE payment_transfers
         SET type = 'offramp', direction = 'outbound', source_address = ?,
             destination_address = NULL, amount = '0.2', fiat_amount = NULL, signature = ?
         WHERE id = ?`)
      .bind(sourceAddress, submittedSignature, TRANSFER_ID)
      .run();
    const res = await sendMoonpayWebhook({
      type: "sell_transaction_updated",
      data: {
        id: moonpayTransactionId,
        status: "completed",
        updatedAt: "2026-06-18T11:00:00.000Z",
        customerId: MOONPAY_CUSTOMER_ID,
        externalTransactionId: TRANSFER_ID,
        baseCurrencyAmount: 0.2,
        quoteCurrencyAmount: 16.31,
        refundWalletAddress: sourceAddress,
        depositHash: providerSignature,
        depositWallet: { walletAddress: destinationAddress },
        baseCurrency: { code: "sol" },
      },
    });
    expect(res.status).toBe(200);
    const transfer = await getDb(env)
      .prepare(`SELECT status, amount, fiat_amount, source_address, destination_address,
                signature, provider_reference
         FROM payment_transfers WHERE id = ?`)
      .bind(TRANSFER_ID)
      .first<{
        status: string;
        amount: string | null;
        fiat_amount: string | null;
        source_address: string | null;
        destination_address: string | null;
        signature: string | null;
        provider_reference: string | null;
      }>();
    expect(transfer).toEqual({
      status: "settling",
      amount: "0.2",
      fiat_amount: null,
      source_address: sourceAddress,
      destination_address: null,
      signature: submittedSignature,
      provider_reference: moonpayTransactionId,
    });
  });
  it("links the MoonPay customer to the counterparty and keeps the link stable on redelivery", async () => {
    const first = await sendMoonpayWebhook(completedPayload);
    expect(first.status).toBe(200);
    const link = await getDb(env)
      .prepare(`SELECT id, counterparty_id, provider, provider_customer_reference, status
         FROM counterparty_provider_accounts
         WHERE counterparty_id = ? AND provider = 'moonpay'`)
      .bind(COUNTERPARTY_ID)
      .first<{
        id: string;
        counterparty_id: string;
        provider: string;
        provider_customer_reference: string;
        status: string;
      }>();
    expect(link).toMatchObject({
      counterparty_id: COUNTERPARTY_ID,
      provider: "moonpay",
      provider_customer_reference: MOONPAY_CUSTOMER_ID,
      status: "active",
    });
    const second = await sendMoonpayWebhook(completedPayload);
    expect(second.status).toBe(200);
    const rows = await getDb(env)
      .prepare(`SELECT id FROM counterparty_provider_accounts
         WHERE counterparty_id = ? AND provider = 'moonpay'`)
      .bind(COUNTERPARTY_ID)
      .all<{
        id: string;
      }>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0].id).toBe(required(link).id);
  });
  it("keeps an unfunded transfer retryable when a buy attempt fails without economics", async () => {
    const res = await sendMoonpayWebhook({
      type: "transaction_failed",
      externalCustomerId: "MOONPAY-ONRAMP-0001",
      data: {
        id: MOONPAY_TRANSACTION_ID,
        status: "failed",
        updatedAt: "2026-06-18T11:00:00.000Z",
        externalTransactionId: TRANSFER_ID,
        failureReason: "kyc_rejected",
      },
    });
    expect(res.status).toBe(200);
    const transfer = await getDb(env)
      .prepare(
        "SELECT status, error, provider_reference, provider_data FROM payment_transfers WHERE id = ?"
      )
      .bind(TRANSFER_ID)
      .first<{
        status: string;
        error: string | null;
        provider_reference: string | null;
        provider_data: {
          settlement?: unknown;
        };
      }>();
    expect(required(transfer).status).toBe("awaiting_payment");
    expect(required(transfer).error).toBeNull();
    expect(required(transfer).provider_reference).toBeNull();
    expect(required(transfer).provider_data.settlement).toBeUndefined();
    const retired = await getDb(env)
      .prepare("SELECT failure_reason FROM moonpay_failed_transactions WHERE transaction_id = ?")
      .bind(MOONPAY_TRANSACTION_ID)
      .first<{ failure_reason: string | null }>();
    expect(retired).toEqual({ failure_reason: "kyc_rejected" });
  });
  it("takes no production delivery on a deployment that admits no production project", async () => {
    const body = JSON.stringify(completedPayload);
    const res = await app.request(
      "/webhooks/payments/ramps/production/moonpay",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Moonpay-Signature-V2": moonpaySignatureHeader(body, Math.floor(Date.now() / 1000), {
            key: MOONPAY_WEBHOOK_KEY,
          }),
        },
        body,
      },
      { ...env, SDP_ALLOW_PRODUCTION_PROJECTS: "false" }
    );

    expect(res.status).toBe(404);
    expect(
      await getDb(env).queryMany(
        "SELECT id FROM ramp_webhook_events WHERE environment = 'production'"
      )
    ).toEqual([]);
  });
  it("rejects a moonpay webhook whose signed timestamp is outside the replay window", async () => {
    const body = JSON.stringify(completedPayload);
    const staleHeader = moonpaySignatureHeader(body, Math.floor(Date.now() / 1000) - 6 * 60, {
      key: MOONPAY_WEBHOOK_KEY,
    });
    const res = await app.request(
      "/webhooks/payments/ramps/sandbox/moonpay",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Moonpay-Signature-V2": staleHeader },
        body,
      },
      env
    );
    expect(res.status).toBe(401);
    const transfer = await getDb(env)
      .prepare("SELECT status FROM payment_transfers WHERE id = ?")
      .bind(TRANSFER_ID)
      .first<{
        status: string;
      }>();
    expect(required(transfer).status).toBe("awaiting_payment");
  });
  it("rejects a moonpay webhook with an invalid signature", async () => {
    const body = JSON.stringify(completedPayload);
    const wrongKeyHeader = moonpaySignatureHeader(body, Math.floor(Date.now() / 1000), {
      key: "wrong_webhook_key",
    });
    const res = await app.request(
      "/webhooks/payments/ramps/sandbox/moonpay",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Moonpay-Signature-V2": wrongKeyHeader },
        body,
      },
      env
    );
    expect(res.status).toBe(401);
  });
  it("refuses an oversized body before verifying its signature", async () => {
    const res = await app.request(
      "/webhooks/payments/ramps/sandbox/moonpay",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Moonpay-Signature-V2": "t=1,s=deadbeef" },
        body: "x".repeat(1024 * 1024 + 1),
      },
      env
    );
    expect(res.status).toBe(413);
  });
});

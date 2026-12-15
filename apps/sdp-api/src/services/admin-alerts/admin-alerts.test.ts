import type {
  PaymentTransferBatchStatus,
  PaymentTransferStatus,
  PaymentTransferType,
} from "@sdp/types/payments";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { z } from "zod";
import { adminAlertEmailsCron } from "@/cron/admin-alert-emails";
import { getDb } from "@/db/client";
import { runWithSystemDatabaseIdentity } from "@/db/identity";
import type { PaymentTransferDirection } from "@/db/repositories/payments.repository";
import { app } from "@/index";
import { createSystemAuditService, type SystemAuditLogEntry } from "@/services/audit.service";
import { ALL_API_KEY_GRANTS, TEST_API_KEY, TEST_SEEDED_API_KEY } from "@/test/fixtures/api-keys";
import { TEST_ORG, TEST_USER } from "@/test/fixtures/organizations";
import { signSeededClerkMember } from "@/test/helpers/clerk-member";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { seedApiKeyRow, seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";
import { type AdminAlertDetails, adminAlertEmail, type MoneyMovementCounts } from "./content";
import { adminAlertEmailsEnabled, deliverAdminAlerts } from "./deliver";
import {
  ADMIN_ALERT_MAX_AGE_MS,
  enqueueConfigAlerts,
  enqueueMoneyAlerts,
  MONEY_WINDOW_MS,
} from "./enqueue";

const ORGANIZATION_ID = TEST_SEEDED_API_KEY.organizationId;
const PRODUCTION_PROJECT = `prj_${ORGANIZATION_ID}_production`;
const SANDBOX_PROJECT = `prj_${ORGANIZATION_ID}_sandbox`;
/** An admin who is not a member of the production project. */
const OTHER_ADMIN = { id: "usr_alert_other_admin", email: "other-admin@example.com" };
const MEMBER = { id: "usr_alert_member", email: "member@example.com" };
const ITERABLE_SEND_URL = "https://api.iterable.com/api/email/target";
const DASHBOARD = "https://dashboard.example.com";

let adminToken: string;
let iterable: MockInstance<typeof fetch>;

const sentEmailSchema = z.object({
  recipientEmail: z.string(),
  dataFields: z.object({ subject: z.string(), body: z.string(), bodyHtml: z.string() }).loose(),
});

function sentEmails() {
  return iterable.mock.calls
    .filter(([url]) => String(url) === ITERABLE_SEND_URL)
    .map(([, init]) => {
      const sent = sentEmailSchema.parse(JSON.parse(String(init?.body)));
      return { to: sent.recipientEmail, ...sent.dataFields };
    });
}

function asWorker<T>(fn: () => Promise<T>): Promise<T> {
  return runWithSystemDatabaseIdentity("admin-alert-emails", fn);
}

/** One Worker run, as the cron does it. */
async function runWorker(now = new Date()) {
  return asWorker(async () => {
    await enqueueConfigAlerts(env, now);
    await enqueueMoneyAlerts(env, now);
    return deliverAdminAlerts(env, () => now);
  });
}

function audit(entry: Omit<SystemAuditLogEntry, "organizationId">) {
  return asWorker(() =>
    createSystemAuditService(env).logSystem({ organizationId: ORGANIZATION_ID, ...entry })
  );
}

async function seedOrganization(): Promise<void> {
  const db = getDb(env);
  await db
    .prepare("INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, ?, ?)")
    .bind(ORGANIZATION_ID, "Acme Pay", TEST_ORG.slug, TEST_ORG.tier, TEST_ORG.status)
    .run();
  for (const [user, role, name] of [
    [{ id: TEST_USER.id, email: TEST_USER.email }, "admin", "Ada Admin"],
    [OTHER_ADMIN, "admin", null],
    [MEMBER, "member", "Max Member"],
  ] as const) {
    await db
      .prepare("INSERT INTO users (id, email, name, status) VALUES (?, ?, ?, 'active')")
      .bind(user.id, user.email, name)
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
    members: [TEST_USER.id, MEMBER.id],
    productionEntitled: true,
  });
  await seedApiKeyRow(env, TEST_API_KEY, {
    ...TEST_SEEDED_API_KEY,
    grants: ALL_API_KEY_GRANTS,
  });
  adminToken = await signSeededClerkMember(env, db, TEST_USER.id, ORGANIZATION_ID);
}

/** Puts every cursor where this test's history starts; the policy cursor starts with money's. */
async function resetCursors(moneyFrom: number): Promise<void> {
  await asWorker(async () => {
    const db = getDb(env);
    await db.execute("UPDATE admin_alert_cursors SET position = 0 WHERE source = 'audit_ledger'");
    await db.execute(
      "UPDATE admin_alert_cursors SET position = ? WHERE source IN ('money', 'custody_policy')",
      [moneyFrom]
    );
  });
}

async function insertTransfer(input: {
  id: string;
  projectId: string;
  createdAt: string;
  type?: PaymentTransferType;
  direction?: PaymentTransferDirection;
  status?: PaymentTransferStatus;
}) {
  await asWorker(() =>
    getDb(env).execute(
      `INSERT INTO payment_transfers (id, organization_id, project_id, wallet_id, source_address,
         destination_address, token, amount, type, direction, status, created_at, updated_at)
       VALUES (?, ?, ?, 'wal_1', 'src', 'dst', 'USDC', '1000000', ?, ?, ?, ?, ?)`,
      [
        input.id,
        ORGANIZATION_ID,
        input.projectId,
        input.type ?? "transfer",
        input.direction ?? "outbound",
        input.status ?? "processing",
        input.createdAt,
        input.createdAt,
      ]
    )
  );
}

async function insertBatch(
  id: string,
  projectId: string,
  createdAt: string,
  status: PaymentTransferBatchStatus = "processing"
) {
  await asWorker(() =>
    getDb(env).execute(
      `INSERT INTO payment_transfer_batches (id, organization_id, project_id, source_wallet_id,
         source_address, token, status, recipient_count, created_at, updated_at)
       VALUES (?, ?, ?, 'cwlt_1', 'src', 'USDC', ?, 250, ?, ?)`,
      [id, ORGANIZATION_ID, projectId, status, createdAt, createdAt]
    )
  );
}

/** A recurring collection's attempt, which marks its transfer as a collection. */
async function insertCollectionAttempt(transferId: string, projectId: string, createdAt: string) {
  await asWorker(async () => {
    const db = getDb(env);
    await db.execute(
      `INSERT INTO counterparties (id, organization_id, project_id, entity_type, display_name)
       VALUES ('cp_alert', ?, ?, 'individual', 'Subscriber')`,
      [ORGANIZATION_ID, projectId]
    );
    await db.execute(
      `INSERT INTO payment_subscription_plans (id, organization_id, project_id, owner_wallet_id,
         owner_address, token, amount, period_hours, program_plan_id, status)
       VALUES ('pplan_alert', ?, ?, 'cwlt_1', 'owner', 'USDC', '1000000', 720, 'plan', 'active')`,
      [ORGANIZATION_ID, projectId]
    );
    await db.execute(
      `INSERT INTO payment_subscriptions (id, organization_id, project_id, plan_id, counterparty_id,
         subscriber_address, status)
       VALUES ('psub_alert', ?, ?, 'pplan_alert', 'cp_alert', 'subscriber', 'active')`,
      [ORGANIZATION_ID, projectId]
    );
    await db.execute(
      `INSERT INTO payment_subscription_collection_attempts (id, organization_id, project_id,
         subscription_id, transfer_id, token, amount, due_at, status, metadata, created_at, updated_at)
       VALUES ('psca_alert', ?, ?, 'psub_alert', ?, 'USDC', '1000000', ?, 'processing',
         '{"source":"manual","recurringPaymentId":"prp_alert","initiatedByKeyId":null}'::jsonb, ?, ?)`,
      [ORGANIZATION_ID, projectId, transferId, createdAt, createdAt, createdAt]
    );
  });
}

/** One audit entry per configuration event, as its writer records it, and the subject it emails. */
const CONFIG_EVENTS: [string, Omit<SystemAuditLogEntry, "organizationId">, string][] = [
  [
    "an invitation",
    {
      action: "invite",
      resourceType: "invitation",
      metadata: { email: "x@y.z", role: "admin" },
    },
    "Member invited in Acme Pay",
  ],
  [
    "a role change",
    {
      action: "update",
      resourceType: "member",
      resourceId: `mem_${MEMBER.id}`,
      metadata: { userId: MEMBER.id, previousRole: "member", role: "admin" },
    },
    "Member role changed in Acme Pay",
  ],
  [
    "a removal",
    {
      action: "delete",
      resourceType: "member",
      resourceId: `mem_${MEMBER.id}`,
      metadata: { userId: MEMBER.id, left: false },
    },
    "Member removed in Acme Pay",
  ],
  [
    "a mainnet entitlement change",
    {
      action: "update",
      resourceType: "organization",
      resourceId: ORGANIZATION_ID,
      metadata: { event: "production_entitlement_changed", enabled: false, source: "clerk" },
    },
    "Mainnet disabled in Acme Pay",
  ],
  [
    "a custody connection completed",
    {
      action: "check",
      resourceType: "custody_connection",
      resourceId: "cconn_alert",
      metadata: {
        event: "provider_credential_installation_completed",
        provider: "fireblocks",
        projectId: PRODUCTION_PROJECT,
        auditPhase: "outcome",
        auditIntentId: "aint_1",
      },
    },
    "Custody connected in Acme Pay",
  ],
  [
    "a custody connection deactivated",
    {
      action: "deactivate",
      resourceType: "custody_connection",
      resourceId: "cconn_alert",
      metadata: {
        event: "custody_connection_deactivated",
        provider: "fireblocks",
        projectId: PRODUCTION_PROJECT,
        auditPhase: "outcome",
        auditIntentId: "aint_2",
      },
    },
    "Custody disconnected in Acme Pay",
  ],
  [
    "a custody wallet created",
    {
      action: "create",
      resourceType: "custody_wallet",
      resourceId: "cwlt_alert",
      metadata: {
        event: "custody_wallet_created",
        projectId: PRODUCTION_PROJECT,
        provider: "fireblocks",
        result: "created",
        auditPhase: "outcome",
        auditIntentId: "aint_3",
      },
    },
    "Wallet created in Acme Pay",
  ],
];

/** The custody wallet event, an alert of a topic an admin can turn off (`custody_wallets`). */
const WALLET_CREATED = (() => {
  const entry = CONFIG_EVENTS.find(([name]) => name === "a custody wallet created")?.[1];
  if (!entry) throw new Error("CONFIG_EVENTS has no custody wallet event");
  return entry;
})();

/** Turns these topics off for one admin, as their own preferences store them. */
function muteTopics(userId: string, topics: readonly string[]) {
  return asWorker(() =>
    getDb(env).execute(
      "UPDATE organization_members SET muted_alert_topics = ?::text[] WHERE organization_id = ? AND user_id = ?",
      [topics, ORGANIZATION_ID, userId]
    )
  );
}

const ALL_TOPICS = ["api_keys", "custody_wallets", "custody_policy"] as const;

describe("admin alert emails (HOO-2299)", () => {
  // A window well in the past, aligned to the digest's windows.
  const windowStart =
    Math.floor(Date.parse("2026-10-30T10:00:00.000Z") / MONEY_WINDOW_MS) * MONEY_WINDOW_MS;
  const inWindow = new Date(windowStart + 10_000).toISOString();
  const afterWindow = new Date(windowStart + MONEY_WINDOW_MS + 5 * 60_000);

  beforeEach(async () => {
    await seedTestDatabase(env);
    await seedOrganization();
    await resetCursors(windowStart);
    env.ITERABLE_API_URL = "https://api.iterable.com";
    env.ITERABLE_API_KEY = "0123456789abcdef0123456789abcdef";
    env.ITERABLE_TRANSACTIONAL_CAMPAIGN_ID = "4242";
    env.FRONTEND_URL = DASHBOARD;
    const realFetch = globalThis.fetch;
    iterable = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) =>
        String(input) === ITERABLE_SEND_URL
          ? Response.json({ msg: "", code: "Success", params: null })
          : realFetch(input, init)
      );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    env.ITERABLE_API_URL = undefined;
    env.ITERABLE_API_KEY = undefined;
    env.ITERABLE_TRANSACTIONAL_CAMPAIGN_ID = undefined;
    await clearKVStores(env);
  });

  describe("configuration changes email every organization admin", () => {
    it("emails each admin once when a project API key is created", async () => {
      const response = await app.request(
        `/v1/projects/${PRODUCTION_PROJECT}/api-keys`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "ci-deployer",
            grants: ["integrations.read"],
            walletScope: "all",
          }),
        },
        env
      );
      expect(response.status).toBe(201);

      await runWorker();
      const emails = sentEmails();
      expect(emails.map((email) => email.to).sort()).toEqual(
        [OTHER_ADMIN.email, TEST_USER.email].sort()
      );
      expect(emails[0]?.subject).toBe("API key created in Acme Pay");
      expect(emails[0]?.body).toContain("A new API key, ci-deployer, was created.");
      expect(emails[0]?.body).toContain("Network: Mainnet");
      expect(emails[0]?.body).toContain("By: Ada Admin");
      expect(emails[0]?.body).toMatch(/When: \d{1,2} \w{3} \d{4}, \d{2}:\d{2} UTC/);
      expect(emails[0]?.body).toContain(`${DASHBOARD}/dashboard/${PRODUCTION_PROJECT}/api-keys`);
      expect(emails[0]?.body).not.toMatch(/sk_|secret/i);
      expect(emails[0]?.bodyHtml).toContain(
        `href="${DASHBOARD}/dashboard/${PRODUCTION_PROJECT}/api-keys"`
      );
    });

    it("emails each admin once when a mainnet API key is revoked", async () => {
      const created = await app.request(
        `/v1/projects/${PRODUCTION_PROJECT}/api-keys`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "leaked",
            grants: ["integrations.read"],
            walletScope: "all",
          }),
        },
        env
      );
      expect(created.status).toBe(201);
      const keyId = z
        .object({ data: z.object({ apiKey: z.object({ id: z.string() }) }) })
        .parse(await created.json()).data.apiKey.id;
      await runWorker();
      iterable.mockClear();

      const revoked = await app.request(
        `/v1/api-keys/${keyId}`,
        {
          method: "DELETE",
          headers: {
            Authorization: `Bearer ${adminToken}`,
            "Content-Type": "application/json",
            "x-project-id": PRODUCTION_PROJECT,
          },
          body: JSON.stringify({ confirmation: "leaked" }),
        },
        env
      );
      expect(revoked.status).toBe(200);
      await runWorker();
      const emails = sentEmails();
      expect(emails.map((email) => email.subject)).toEqual([
        "API key revoked in Acme Pay",
        "API key revoked in Acme Pay",
      ]);
      expect(emails[0]?.body).toContain("Project: ");
    });

    it("sends nothing for an API key created in a devnet project", async () => {
      const response = await app.request(
        `/v1/projects/${SANDBOX_PROJECT}/api-keys`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "dev-key",
            grants: ["integrations.read"],
            walletScope: "all",
          }),
        },
        env
      );
      expect(response.status).toBe(201);
      await runWorker();
      expect(sentEmails()).toHaveLength(0);
    });

    it.each(CONFIG_EVENTS)("emails each admin once for %s", async (_, entry, subject) => {
      await audit({ ...entry, status: "success" });
      await runWorker();
      const emails = sentEmails();
      expect(emails).toHaveLength(2);
      expect(new Set(emails.map((email) => email.subject))).toEqual(new Set([subject]));
    });

    it("still welcomes the organization to mainnet whatever its admins turned off", async () => {
      await muteTopics(TEST_USER.id, ALL_TOPICS);
      await muteTopics(OTHER_ADMIN.id, ALL_TOPICS);
      await audit({
        action: "update",
        resourceType: "organization",
        resourceId: ORGANIZATION_ID,
        metadata: { event: "production_entitlement_changed", enabled: true, source: "clerk" },
      });
      await runWorker();
      const emails = sentEmails();
      expect(emails.length).toBeGreaterThan(0);
      expect(emails[0]?.body).toContain(
        "Acme Pay can now use mainnet. Sign in to start with your production project."
      );
      expect(emails[0]?.body).toContain("Open dashboard");
      expect(emails[0]?.body).not.toContain("If you did not expect this change");
    });

    it("names the member a role change is about", async () => {
      await audit({
        action: "update",
        resourceType: "member",
        metadata: { userId: MEMBER.id, previousRole: "member", role: "admin" },
      });
      await runWorker();
      const [email] = sentEmails();
      expect(email?.body).toContain("Max Member (member@example.com) is now admin in Acme Pay.");
      expect(email?.body).toContain("Role: Member to Admin");
    });

    describe("emails the admin a change took admin access from", () => {
      it("emails a removed admin, who is no longer an admin", async () => {
        await audit({
          action: "delete",
          resourceType: "member",
          userId: TEST_USER.id,
          metadata: { userId: OTHER_ADMIN.id, previousRole: "admin", left: false },
        });
        await asWorker(() =>
          getDb(env).execute(
            "UPDATE organization_members SET status = 'removed' WHERE user_id = ?",
            [OTHER_ADMIN.id]
          )
        );
        await runWorker();
        const emails = sentEmails();
        expect(emails.map((email) => email.to).sort()).toEqual(
          [OTHER_ADMIN.email, TEST_USER.email].sort()
        );
        const affected = emails.find((email) => email.to === OTHER_ADMIN.email);
        expect(affected?.subject).toBe("Member removed in Acme Pay");
        expect(affected?.body).toContain("this change removed your admin access to Acme Pay");
      });

      it("emails a demoted admin, whatever they turned off", async () => {
        await muteTopics(OTHER_ADMIN.id, ALL_TOPICS);
        await audit({
          action: "update",
          resourceType: "member",
          metadata: { userId: OTHER_ADMIN.id, previousRole: "admin", role: "member" },
        });
        await asWorker(() =>
          getDb(env).execute("UPDATE organization_members SET role = 'member' WHERE user_id = ?", [
            OTHER_ADMIN.id,
          ])
        );
        await runWorker();
        const affected = sentEmails().find((email) => email.to === OTHER_ADMIN.email);
        expect(affected?.subject).toBe("Member role changed in Acme Pay");
        expect(affected?.body).toContain("this change removed your admin access to Acme Pay");
      });

      it("does not email a member whose role change kept or never gave admin access", async () => {
        await audit({
          action: "update",
          resourceType: "member",
          metadata: { userId: MEMBER.id, previousRole: "member", role: "viewer" },
        });
        await runWorker();
        expect(
          sentEmails()
            .map((email) => email.to)
            .sort()
        ).toEqual([OTHER_ADMIN.email, TEST_USER.email].sort());
      });

      it("does not email an admin who left on their own", async () => {
        await audit({
          action: "delete",
          resourceType: "member",
          userId: OTHER_ADMIN.id,
          metadata: { userId: OTHER_ADMIN.id, previousRole: "admin", left: true },
        });
        await asWorker(() =>
          getDb(env).execute(
            "UPDATE organization_members SET status = 'removed' WHERE user_id = ?",
            [OTHER_ADMIN.id]
          )
        );
        await runWorker();
        expect(sentEmails().map((email) => email.to)).toEqual([TEST_USER.email]);
      });
    });

    it("ignores a custody intent, a started event, and a replayed wallet outcome", async () => {
      await audit({
        action: "deactivate",
        resourceType: "custody_connection",
        metadata: {
          event: "custody_connection_deactivation_started",
          projectId: PRODUCTION_PROJECT,
        },
      });
      await audit({
        action: "create",
        resourceType: "custody_wallet",
        metadata: {
          event: "custody_wallet_created",
          projectId: PRODUCTION_PROJECT,
          result: "already_recorded",
          auditPhase: "outcome",
        },
      });
      await runWorker();
      expect(sentEmails()).toHaveLength(0);
    });

    it("ignores a failed entry, an audit intent, and entries no alert covers", async () => {
      await audit({ action: "invite", resourceType: "invitation", status: "failure" });
      await audit({ action: "read", resourceType: "organization" });
      await audit({ action: "update", resourceType: "api_key", metadata: { name: "renamed" } });
      await audit({
        action: "maintenance",
        resourceType: "audit_ledger",
        metadata: { auditPhase: "intent", target: { action: "create" } },
      });
      await runWorker();
      expect(sentEmails()).toHaveLength(0);
    });

    it("escapes customer-supplied names in the HTML part and keeps the line breaks", async () => {
      await asWorker(() =>
        getDb(env).execute("UPDATE organizations SET name = ? WHERE id = ?", [
          "Acme <b>Pay</b> & Co",
          ORGANIZATION_ID,
        ])
      );
      await audit({ action: "invite", resourceType: "invitation", metadata: { role: "member" } });
      await runWorker();
      const [email] = sentEmails();
      expect(email?.body).toContain("Organization: Acme <b>Pay</b> & Co");
      expect(email?.bodyHtml).toContain("Acme &lt;b&gt;Pay&lt;/b&gt; &amp; Co</td>");
      expect(email?.bodyHtml).not.toContain("<b>");
    });

    it("reads the clock at each send, so a slow batch still backs off its failures", async () => {
      await audit({ action: "invite", resourceType: "invitation", metadata: { role: "member" } });
      await asWorker(() => enqueueConfigAlerts(env));
      iterable.mockImplementation(async () => new Response("down", { status: 500 }));
      // Each read of the clock is 20 seconds after the last, as in a run whose sends are slow.
      const start = Date.now();
      const step = 20_000;
      let reads = 0;
      const clock = () => new Date(start + step * reads++);
      expect(await asWorker(() => deliverAdminAlerts(env, clock))).toMatchObject({ failed: 2 });

      const retries = await asWorker(() =>
        getDb(env).queryMany<{ claimed_until: string }>(
          "SELECT claimed_until FROM admin_alert_deliveries ORDER BY claimed_until"
        )
      );
      // Read 0 abandons; then claim (1), fail (2), claim (3), fail (4): each retry is a minute
      // after its own failure, not after the run's start. Read 5 finds nothing due yet.
      expect(retries.map((row) => row.claimed_until)).toEqual([
        new Date(start + 2 * step + 60_000).toISOString(),
        new Date(start + 4 * step + 60_000).toISOString(),
      ]);
    });

    it("does not send a queued alert to an admin who turned its topic off since", async () => {
      await audit({ ...WALLET_CREATED, status: "success" });
      await asWorker(() => enqueueConfigAlerts(env));
      await muteTopics(OTHER_ADMIN.id, ["custody_wallets"]);
      expect(await asWorker(() => deliverAdminAlerts(env))).toMatchObject({
        sent: 1,
        suppressed: 1,
      });
      expect(sentEmails().map((email) => email.to)).toEqual([TEST_USER.email]);
    });

    it("does not send a queued alert to someone who is no longer an admin", async () => {
      await audit({ action: "invite", resourceType: "invitation", metadata: { role: "member" } });
      await asWorker(() => enqueueConfigAlerts(env));
      await asWorker(() =>
        getDb(env).execute(
          "UPDATE organization_members SET role = 'member' WHERE organization_id = ? AND user_id = ?",
          [ORGANIZATION_ID, OTHER_ADMIN.id]
        )
      );
      expect(await asWorker(() => deliverAdminAlerts(env))).toMatchObject({
        sent: 1,
        suppressed: 1,
      });
      expect(sentEmails().map((email) => email.to)).toEqual([TEST_USER.email]);
    });

    it("holds a kind a newer revision wrote and still sends the rest of the batch", async () => {
      // As after a rollback: an alert of a kind this revision does not know, written first.
      await asWorker(async () => {
        const db = getDb(env);
        await db.execute(
          `INSERT INTO admin_alerts (id, organization_id, kind, source_key, details, occurred_at, created_at)
           VALUES ('aalt_future', ?, 'from_a_newer_revision', 'future:1', '{}'::jsonb, ?, ?)`,
          [ORGANIZATION_ID, new Date().toISOString(), "2026-01-01T00:00:00.000Z"]
        );
        await db.execute(
          `INSERT INTO admin_alert_deliveries (alert_id, organization_id, user_id, email, audience, created_at)
           VALUES ('aalt_future', ?, ?, ?, 'admin', ?)`,
          [
            ORGANIZATION_ID,
            TEST_USER.id,
            TEST_USER.email,
            new Date(Date.now() - 1000).toISOString(),
          ]
        );
      });
      await audit({ action: "invite", resourceType: "invitation", metadata: { role: "member" } });
      const now = new Date();
      expect(await runWorker(now)).toMatchObject({ sent: 2, held: 1, failed: 0 });
      expect(sentEmails()).toHaveLength(2);
      const held = await asWorker(() =>
        getDb(env).queryOne<{ status: string; attempts: number; claimed_until: string | null }>(
          "SELECT status, attempts, claimed_until FROM admin_alert_deliveries WHERE alert_id = 'aalt_future'"
        )
      );
      expect(held).toMatchObject({ status: "pending", attempts: 0 });
      // Held for the hour, not the five-minute claim.
      expect(new Date(held?.claimed_until ?? 0).getTime()).toBe(now.getTime() + 60 * 60_000);
    });

    it("does not email an admin twice when a run repeats", async () => {
      await audit({ action: "invite", resourceType: "invitation", metadata: { role: "member" } });
      await runWorker();
      await runWorker();
      const later = new Date(Date.now() + 2 * 60 * 60_000);
      await asWorker(() => deliverAdminAlerts(env, () => later));
      expect(sentEmails()).toHaveLength(2);
    });

    it("retries only the failed delivery, and sends it once", async () => {
      await audit({ action: "invite", resourceType: "invitation", metadata: { role: "member" } });
      iterable.mockImplementation(async (_input, init) => {
        const to = sentEmailSchema.parse(JSON.parse(String(init?.body))).recipientEmail;
        return to === OTHER_ADMIN.email
          ? new Response("down", { status: 500 })
          : Response.json({ msg: "", code: "Success", params: null });
      });
      const first = await runWorker();
      expect(first).toMatchObject({ sent: 1, failed: 1 });

      iterable.mockImplementation(async () =>
        Response.json({ msg: "", code: "Success", params: null })
      );
      // Before the backoff ends nothing is due; after it, only the failed one.
      expect(await runWorker()).toMatchObject({ sent: 0, failed: 0 });
      const later = await runWorker(new Date(Date.now() + 2 * 60_000));
      expect(later).toMatchObject({ sent: 1, failed: 0 });
      expect(
        sentEmails()
          .map((email) => email.to)
          .sort()
      ).toEqual([TEST_USER.email, OTHER_ADMIN.email, OTHER_ADMIN.email].sort());
      expect(await runWorker(new Date(Date.now() + 3 * 60 * 60_000))).toMatchObject({ sent: 0 });
    });

    function setPreferences(mutedTopics: unknown, authorization = `Bearer ${adminToken}`) {
      return app.request(
        "/v1/members/me/alert-emails",
        {
          method: "PUT",
          headers: { Authorization: authorization, "Content-Type": "application/json" },
          body: JSON.stringify({ mutedTopics }),
        },
        env
      );
    }

    it("skips an admin who turned a topic off, and only for that topic", async () => {
      const response = await setPreferences(["custody_wallets", "api_keys", "custody_wallets"]);
      expect(response.status).toBe(200);
      expect((await response.json()).data).toEqual({
        mutedTopics: ["api_keys", "custody_wallets"],
      });
      const read = await app.request(
        "/v1/members/me/alert-emails",
        { headers: { Authorization: `Bearer ${adminToken}` } },
        env
      );
      expect((await read.json()).data).toEqual({ mutedTopics: ["api_keys", "custody_wallets"] });

      await audit({ ...WALLET_CREATED, status: "success" });
      await audit({ action: "invite", resourceType: "invitation", metadata: { role: "member" } });
      await runWorker();
      expect(
        sentEmails()
          .map((email) => [email.to, email.subject])
          .sort()
      ).toEqual(
        [
          [OTHER_ADMIN.email, "Wallet created in Acme Pay"],
          [OTHER_ADMIN.email, "Member invited in Acme Pay"],
          [TEST_USER.email, "Member invited in Acme Pay"],
        ].sort()
      );
    });

    it("raises no alert when an admin changes their own preferences", async () => {
      expect((await setPreferences(["custody_policy"])).status).toBe(200);
      await runWorker();
      expect(sentEmails()).toHaveLength(0);
      expect((await setPreferences([])).status).toBe(200);
      const stored = await asWorker(() =>
        getDb(env).queryOne<{ muted_alert_topics: string[] }>(
          "SELECT muted_alert_topics FROM organization_members WHERE user_id = ?",
          [TEST_USER.id]
        )
      );
      expect(stored?.muted_alert_topics).toEqual([]);
    });

    it("keeps a topic a newer revision stored, and reads only the ones it knows", async () => {
      await muteTopics(TEST_USER.id, ["api_keys", "from_a_newer_revision"]);
      const read = await app.request(
        "/v1/members/me/alert-emails",
        { headers: { Authorization: `Bearer ${adminToken}` } },
        env
      );
      expect((await read.json()).data).toEqual({ mutedTopics: ["api_keys"] });

      const response = await setPreferences(["custody_policy"]);
      expect((await response.json()).data).toEqual({ mutedTopics: ["custody_policy"] });
      const stored = await asWorker(() =>
        getDb(env).queryOne<{ muted_alert_topics: string[] }>(
          "SELECT muted_alert_topics FROM organization_members WHERE user_id = ?",
          [TEST_USER.id]
        )
      );
      expect(stored?.muted_alert_topics).toEqual(["custody_policy", "from_a_newer_revision"]);
    });

    it("refuses a topic that is always sent or unknown", async () => {
      expect((await setPreferences(["money_movement"])).status).toBe(400);
      expect((await setPreferences(["members"])).status).toBe(400);
    });

    it("keeps the preferences when the change cannot be audited", async () => {
      const constraint = "sdp_test_fail_preferences_audit";
      await getDb(env).execute(
        `ALTER TABLE audit_logs ADD CONSTRAINT ${constraint}
           CHECK (resource_type IS DISTINCT FROM 'alert_email_preferences') NOT VALID`
      );
      try {
        expect((await setPreferences(ALL_TOPICS)).status).toBe(500);
      } finally {
        await getDb(env).execute(`ALTER TABLE audit_logs DROP CONSTRAINT IF EXISTS ${constraint}`);
      }
      const stored = await asWorker(() =>
        getDb(env).queryOne<{ muted_alert_topics: string[] }>(
          "SELECT muted_alert_topics FROM organization_members WHERE user_id = ?",
          [TEST_USER.id]
        )
      );
      expect(stored?.muted_alert_topics).toEqual([]);
    });

    it("refuses an API key changing alert email preferences", async () => {
      expect((await setPreferences([], `Bearer ${TEST_API_KEY.raw}`)).status).toBe(403);
    });

    it("no longer takes an organization-wide alert email switch", async () => {
      const response = await app.request(
        `/v1/organizations/${ORGANIZATION_ID}`,
        {
          method: "PATCH",
          headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ settings: { alertEmails: false } }),
        },
        env
      );
      expect(response.status).toBe(400);
    });
  });

  describe("money movement emails every organization admin, one digest per window", () => {
    it("sends one email per admin for transfers, a batch, a collection and a deposit", async () => {
      await insertTransfer({ id: "ptx_1", projectId: PRODUCTION_PROJECT, createdAt: inWindow });
      await insertTransfer({ id: "ptx_2", projectId: PRODUCTION_PROJECT, createdAt: inWindow });
      await insertBatch("pbat_1", PRODUCTION_PROJECT, inWindow);
      // A batch's chunk transfers count as its one batch, not as transfers.
      await insertTransfer({
        id: "ptx_chunk",
        projectId: PRODUCTION_PROJECT,
        createdAt: inWindow,
        type: "transfer_batch",
      });
      await insertTransfer({
        id: "ptx_recurring",
        projectId: PRODUCTION_PROJECT,
        createdAt: inWindow,
      });
      await insertCollectionAttempt("ptx_recurring", PRODUCTION_PROJECT, inWindow);
      await insertTransfer({
        id: "ptx_in",
        projectId: PRODUCTION_PROJECT,
        createdAt: inWindow,
        direction: "inbound",
      });

      const result = await runWorker(afterWindow);
      expect(result.sent).toBe(2);
      const emails = sentEmails();
      // Every admin, whether or not a member of the project; the member gets none.
      expect(emails.map((email) => email.to).sort()).toEqual(
        [OTHER_ADMIN.email, TEST_USER.email].sort()
      );
      const [email] = emails;
      expect(email?.subject).toBe("New payment activity in Default Production Project");
      expect(email?.body).toContain("5 new payments started in Default Production Project.");
      for (const row of [
        "Network: Mainnet",
        "Transfers: 2",
        "Batch payouts: 1",
        "Recurring payments: 1",
        "Deposits: 1",
      ]) {
        expect(email?.body).toContain(row);
      }
      expect(email?.body).toContain(
        `${DASHBOARD}/dashboard/${PRODUCTION_PROJECT}/payments/transactions`
      );
      expect(email?.body).not.toContain("1000000");
      expect(email?.body).not.toContain("dst");
    });

    it("does not count a payment that failed before reaching the chain", async () => {
      await insertTransfer({
        id: "ptx_failed",
        projectId: PRODUCTION_PROJECT,
        createdAt: inWindow,
        status: "failed",
      });
      await insertBatch("pbat_failed", PRODUCTION_PROJECT, inWindow, "failed");
      await runWorker(afterWindow);
      expect(sentEmails()).toHaveLength(0);
    });

    it("writes the digest once, however many runs follow", async () => {
      await insertTransfer({ id: "ptx_1", projectId: PRODUCTION_PROJECT, createdAt: inWindow });
      await runWorker(afterWindow);
      await runWorker(afterWindow);
      await runWorker(new Date(afterWindow.getTime() + 60 * 60_000));
      expect(sentEmails()).toHaveLength(2);
    });

    it("waits for the window to close before writing it", async () => {
      await insertTransfer({ id: "ptx_1", projectId: PRODUCTION_PROJECT, createdAt: inWindow });
      expect(await runWorker(new Date(windowStart + MONEY_WINDOW_MS))).toMatchObject({ sent: 0 });
      expect(sentEmails()).toHaveLength(0);
    });

    it("sends nothing for a devnet project", async () => {
      await insertTransfer({ id: "ptx_1", projectId: SANDBOX_PROJECT, createdAt: inWindow });
      await runWorker(afterWindow);
      expect(sentEmails()).toHaveLength(0);
    });

    it("sends the digest whatever an admin turned off", async () => {
      await muteTopics(TEST_USER.id, ALL_TOPICS);
      await insertTransfer({ id: "ptx_1", projectId: PRODUCTION_PROJECT, createdAt: inWindow });
      await runWorker(afterWindow);
      expect(
        sentEmails()
          .map((email) => email.to)
          .sort()
      ).toEqual([OTHER_ADMIN.email, TEST_USER.email].sort());
    });
  });

  describe("a custody policy refusal emails every organization admin, once a day per wallet and flow", () => {
    const WALLET = "cwlt_policy";

    /** A Fireblocks BYOK wallet in the mainnet project, owned by a custody connection. */
    async function seedPolicyWallet(label: string | null = "Treasury") {
      await asWorker(async () => {
        const db = getDb(env);
        await db.execute(
          `INSERT INTO provider_credentials (id, organization_id, project_id, provider, label,
             scope, source, secret_ref, secret_version_ref,
             credential_fingerprint, status, credential_version, created_by)
           VALUES ('pcred_policy', ?, ?, 'fireblocks', 'Fireblocks', 'project', 'stored',
             'projects/sdp-test/secrets/pcred_policy',
             'projects/sdp-test/secrets/pcred_policy/versions/1', 'sha256:pcred_policy',
             'active', 1, ?)`,
          [ORGANIZATION_ID, PRODUCTION_PROJECT, TEST_USER.id]
        );
        await db.execute(
          `INSERT INTO custody_connections (id, organization_id, project_id, provider, scope,
             provider_credential_id, provider_credential_scope_key, fireblocks_vault_account_id,
             status, created_by)
           VALUES ('cconn_policy', ?, ?, 'fireblocks', 'project', 'pcred_policy', ?, '1',
             'pending', ?)`,
          [ORGANIZATION_ID, PRODUCTION_PROJECT, PRODUCTION_PROJECT, TEST_USER.id]
        );
        await db.execute(
          `INSERT INTO custody_wallets (id, organization_id, project_id, provider, environment,
             custody_connection_id, wallet_id, public_key, label, purpose, status)
           VALUES (?, ?, ?, 'fireblocks', 'production', 'cconn_policy', 'vault_1',
             'policyWalletAddress', ?, 'transfer', 'active')`,
          [WALLET, ORGANIZATION_ID, PRODUCTION_PROJECT, label]
        );
      });
    }

    async function refuseTransfer(
      id: string,
      refusedAt: string,
      { projectId = PRODUCTION_PROJECT, code = "CUSTODY_POLICY_REFUSED" } = {}
    ) {
      await asWorker(() =>
        getDb(env).execute(
          `INSERT INTO payment_transfers (id, organization_id, project_id, custody_wallet_id,
             wallet_id, source_address, destination_address, token, amount, type, direction,
             status, provider_data, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'vault_1', 'src', 'dst', 'USDC', '1000000', 'transfer', 'outbound',
             'failed', ?::jsonb, ?, ?)`,
          [
            id,
            ORGANIZATION_ID,
            projectId,
            WALLET,
            JSON.stringify({ executionFailure: { code } }),
            refusedAt,
            refusedAt,
          ]
        )
      );
    }

    /**
     * A recurring payment whose collection the policy refused, as the collector records it: a
     * failed attempt with the code, and the schedule paused, or resumed again by `resumedAt`.
     */
    async function refuseCollection(refusedAt: string, resumedAt?: string) {
      // The collection's transfer, failed with the code and naming the wallet that signed.
      await refuseTransfer("ptx_policy_collection", refusedAt);
      await asWorker(async () => {
        const db = getDb(env);
        await db.execute(
          `INSERT INTO counterparties (id, organization_id, project_id, entity_type, display_name)
           VALUES ('cp_policy', ?, ?, 'individual', 'Payee')`,
          [ORGANIZATION_ID, PRODUCTION_PROJECT]
        );
        await db.execute(
          `INSERT INTO counterparty_accounts (id, organization_id, project_id, counterparty_id,
             account_kind, label, details, provider_account_data, status)
           VALUES ('cpa_policy', ?, ?, 'cp_policy', 'crypto_wallet', 'Payee wallet',
             '{"network":"solana","address":"dst"}', '{}', 'active')`,
          [ORGANIZATION_ID, PRODUCTION_PROJECT]
        );
        await db.execute(
          `INSERT INTO payment_subscription_plans (id, organization_id, project_id, owner_wallet_id,
             owner_address, token, amount, period_hours, program_plan_id, status)
           VALUES ('pplan_policy', ?, ?, ?, 'owner', 'USDC', '1000000', 720, 'plan_policy', 'active')`,
          [ORGANIZATION_ID, PRODUCTION_PROJECT, WALLET]
        );
        await db.execute(
          `INSERT INTO payment_subscriptions (id, organization_id, project_id, plan_id,
             counterparty_id, subscriber_address, status)
           VALUES ('psub_policy', ?, ?, 'pplan_policy', 'cp_policy', 'subscriber', 'active')`,
          [ORGANIZATION_ID, PRODUCTION_PROJECT]
        );
        if (resumedAt) {
          await db.execute(
            `INSERT INTO custody_wallets (id, organization_id, project_id, provider, environment,
               custody_connection_id, wallet_id, public_key, label, purpose, status)
             VALUES ('cwlt_replacement', ?, ?, 'fireblocks', 'production', 'cconn_policy',
               'vault_2', 'replacementAddress', 'Replacement', 'transfer', 'active')`,
            [ORGANIZATION_ID, PRODUCTION_PROJECT]
          );
        }
        await db.execute(
          `INSERT INTO payment_recurring_payments (id, organization_id, project_id,
             source_custody_wallet_id, source_wallet_id, source_address, counterparty_id,
             counterparty_account_id, destination_address, token, amount, period_hours,
             subscription_id, next_collection_due_at, status, paused_reason, created_at, updated_at)
           VALUES ('prp_policy', ?, ?, ?, 'vault_1', 'src', 'cp_policy', 'cpa_policy', 'dst',
             'USDC', '1000000', 720, 'psub_policy', ?, ?, ?, ?, ?)`,
          [
            ORGANIZATION_ID,
            PRODUCTION_PROJECT,
            resumedAt ? "cwlt_replacement" : WALLET,
            refusedAt,
            resumedAt ? "active" : "paused",
            resumedAt ? null : "custody_policy_refused",
            refusedAt,
            resumedAt ?? refusedAt,
          ]
        );
        await db.execute(
          `INSERT INTO payment_subscription_collection_attempts (id, organization_id, project_id,
             subscription_id, transfer_id, token, amount, due_at, status, error, metadata,
             created_at, updated_at)
           VALUES ('psca_policy', ?, ?, 'psub_policy', 'ptx_policy_collection', 'USDC', '1000000',
             ?, 'failed', 'Fireblocks blocked signing due to a wallet policy.',
             '{"source":"automated","recurringPaymentId":"prp_policy","initiatedByKeyId":null}'::jsonb,
             ?, ?)`,
          [ORGANIZATION_ID, PRODUCTION_PROJECT, refusedAt, refusedAt, refusedAt]
        );
      });
    }

    async function failEarnOperation(failedAt: string) {
      await asWorker(() =>
        getDb(env).execute(
          `INSERT INTO operations (id, organization_id, project_id, environment, kind, status,
             intent, source, principal, action_principal, request_key, fingerprint, action_id,
             terms, error, created_at, updated_at)
           VALUES ('op_policy', ?, ?, 'production', 'earn.deposit', 'failed',
             '{"kind":"earn.deposit"}', ?::jsonb, '{}', '{}', 'policy-key', 'test', 'act_policy',
             '{}', '{"code":"CUSTODY_POLICY_REFUSED","message":"Fireblocks blocked signing"}',
             ?, ?)`,
          [
            ORGANIZATION_ID,
            PRODUCTION_PROJECT,
            JSON.stringify({ walletId: WALLET }),
            failedAt,
            failedAt,
          ]
        )
      );
    }

    it("queues its deliveries, which a revision before this kind never claims", async () => {
      await seedPolicyWallet();
      await refuseTransfer("ptx_refused", inWindow);
      await asWorker(() => enqueueMoneyAlerts(env, afterWindow));
      const statuses = await asWorker(() =>
        getDb(env).queryMany<{ status: string }>(
          `SELECT d.status FROM admin_alert_deliveries d
             JOIN admin_alerts a ON a.id = d.alert_id
            WHERE a.kind = 'custody_policy_refused'`
        )
      );
      expect(statuses.map((row) => row.status)).toEqual(["queued", "queued"]);
      // The claim of the release before this kind, which reads only `pending`.
      const claimable = await asWorker(() =>
        getDb(env).queryMany<{ alert_id: string }>(
          "SELECT alert_id FROM admin_alert_deliveries WHERE status = 'pending'"
        )
      );
      expect(claimable).toEqual([]);
      expect(await asWorker(() => deliverAdminAlerts(env, () => afterWindow))).toMatchObject({
        sent: 2,
      });
    });

    it("reads refusals in windows a revision before this kind closed", async () => {
      await seedPolicyWallet();
      await refuseTransfer("ptx_refused", inWindow);
      // That revision moved the money cursor past the window without reading refusals.
      await asWorker(() =>
        getDb(env).execute("UPDATE admin_alert_cursors SET position = ? WHERE source = 'money'", [
          windowStart + MONEY_WINDOW_MS,
        ])
      );
      expect(await runWorker(afterWindow)).toMatchObject({ sent: 2 });
      expect(sentEmails()[0]?.subject).toBe("Fireblocks policy blocked a payment in Acme Pay");
    });

    it("names the wallet, the flow and the Transfer rule for a refused direct payment", async () => {
      await seedPolicyWallet();
      await refuseTransfer("ptx_refused", inWindow);
      expect(await runWorker(afterWindow)).toMatchObject({ sent: 2 });
      const emails = sentEmails();
      expect(emails.map((email) => email.to).sort()).toEqual(
        [OTHER_ADMIN.email, TEST_USER.email].sort()
      );
      const [email] = emails;
      expect(email?.subject).toBe("Fireblocks policy blocked a payment in Acme Pay");
      for (const text of [
        "Wallet: Treasury",
        "Blocked: Direct payment",
        "Network: Mainnet",
        "Transfer policy rule",
        "new Idempotency-Key",
        `${DASHBOARD}/dashboard/${PRODUCTION_PROJECT}/wallets/vault_1`,
      ]) {
        expect(email?.body).toContain(text);
      }
      expect(email?.body).not.toContain("policyWalletAddress");
      expect(email?.body).not.toContain("1000000");
    });

    it("sends one email a day for a wallet that keeps refusing the same flow", async () => {
      await seedPolicyWallet();
      await refuseTransfer("ptx_refused_1", inWindow);
      await refuseTransfer("ptx_refused_2", new Date(windowStart + 20_000).toISOString());
      await runWorker(afterWindow);
      // A later window the same day.
      const later = windowStart + 2 * 60 * 60_000;
      await refuseTransfer("ptx_refused_3", new Date(later + 10_000).toISOString());
      await runWorker(new Date(later + MONEY_WINDOW_MS + 60_000));
      expect(sentEmails()).toHaveLength(2);
      // The next day emails again.
      const nextDay = windowStart + 24 * 60 * 60_000;
      await refuseTransfer("ptx_refused_4", new Date(nextDay + 10_000).toISOString());
      await runWorker(new Date(nextDay + MONEY_WINDOW_MS + 60_000));
      expect(sentEmails()).toHaveLength(4);
    });

    it("names the Program Call rule for a recurring payment the refusal paused", async () => {
      await seedPolicyWallet();
      // The collection's failed transfer is the recurring payment's, not a direct payment.
      await refuseCollection(inWindow);
      await runWorker(afterWindow);
      const emails = sentEmails();
      expect(emails).toHaveLength(2);
      const [email] = emails;
      expect(email?.subject).toBe("Fireblocks policy blocked a recurring payment in Acme Pay");
      expect(email?.body).toContain("Blocked: Recurring payment");
      expect(email?.body).toContain("Program Call policy rule");
      expect(email?.body).toContain("resume the recurring payment");
    });

    it("names the refused wallet even after a resume moves the schedule to another", async () => {
      await seedPolicyWallet();
      // Resumed onto a replacement wallet before the window is read.
      await refuseCollection(inWindow, new Date(windowStart + 20_000).toISOString());
      await runWorker(afterWindow);
      const emails = sentEmails();
      expect(emails).toHaveLength(2);
      expect(emails[0]?.subject).toBe("Fireblocks policy blocked a recurring payment in Acme Pay");
      expect(emails[0]?.body).toContain("Wallet: Treasury");
      expect(emails[0]?.body).toContain("/wallets/vault_1");
    });

    it("emails for an Earn operation the policy refused", async () => {
      await seedPolicyWallet();
      await failEarnOperation(inWindow);
      await runWorker(afterWindow);
      const [email] = sentEmails();
      expect(email?.subject).toBe("Fireblocks policy blocked an Earn operation in Acme Pay");
      expect(email?.body).toContain("Program Call policy rule");
    });

    it("emails once per flow when one wallet refuses two flows", async () => {
      await seedPolicyWallet();
      await refuseTransfer("ptx_refused", inWindow);
      await refuseCollection(inWindow);
      await runWorker(afterWindow);
      expect(sentEmails()).toHaveLength(4);
    });

    it("names an unlabelled wallet by its provider wallet id", async () => {
      await seedPolicyWallet(null);
      await refuseTransfer("ptx_refused", inWindow);
      await runWorker(afterWindow);
      expect(sentEmails()[0]?.body).toContain("Wallet: vault_1");
      expect(sentEmails()[0]?.body).toContain("from the wallet vault_1 in");
    });

    it("sends nothing for another failure, a devnet project, or to an admin who turned it off", async () => {
      await seedPolicyWallet();
      await refuseTransfer("ptx_failed", inWindow, { code: "TRANSACTION_FAILED" });
      await refuseTransfer("ptx_devnet", inWindow, { projectId: SANDBOX_PROJECT });
      await runWorker(afterWindow);
      expect(sentEmails()).toHaveLength(0);

      await muteTopics(OTHER_ADMIN.id, ["custody_policy"]);
      const later = windowStart + 60 * 60_000;
      await refuseTransfer("ptx_refused", new Date(later + 10_000).toISOString());
      await runWorker(new Date(later + MONEY_WINDOW_MS + 60_000));
      expect(sentEmails().map((email) => email.to)).toEqual([TEST_USER.email]);
    });
  });

  describe("where email is not configured (dev, stage)", () => {
    it.each([
      ["no Iterable key", { ITERABLE_API_KEY: undefined }],
      ["a placeholder Iterable key", { ITERABLE_API_KEY: "placeholder" }],
      ["a placeholder campaign id", { ITERABLE_TRANSACTIONAL_CAMPAIGN_ID: "placeholder" }],
      ["a placeholder Iterable URL", { ITERABLE_API_URL: "placeholder" }],
      ["no dashboard URL", { FRONTEND_URL: undefined }],
      ["a placeholder dashboard URL", { FRONTEND_URL: "placeholder" }],
      ["an http dashboard URL to another host", { FRONTEND_URL: "http://dashboard.example.com" }],
    ] as const)("does not register the cron with %s", (_, overrides) => {
      const configured = { ...env, ...overrides };
      expect(adminAlertEmailsEnabled(configured)).toBe(false);
      expect(adminAlertEmailsCron.enabled(configured)).toBe(false);
    });

    it("registers it where Iterable and the dashboard are both configured", () => {
      expect(adminAlertEmailsCron.enabled(env)).toBe(true);
    });

    it("registers it with a local dashboard over http", () => {
      expect(adminAlertEmailsCron.enabled({ ...env, FRONTEND_URL: "http://localhost:3000" })).toBe(
        true
      );
    });

    it("summarizes at most a day of money when email is turned on long after", async () => {
      const now = new Date(windowStart + 30 * 24 * 60 * 60_000);
      await insertTransfer({
        id: "ptx_old",
        projectId: PRODUCTION_PROJECT,
        createdAt: new Date(now.getTime() - 10 * 24 * 60 * 60_000).toISOString(),
      });
      await insertTransfer({
        id: "ptx_recent",
        projectId: PRODUCTION_PROJECT,
        createdAt: new Date(now.getTime() - ADMIN_ALERT_MAX_AGE_MS / 2).toISOString(),
      });
      // Delivery runs on the real clock, which dated the delivery rows.
      await asWorker(() => enqueueMoneyAlerts(env, now));
      await asWorker(() => deliverAdminAlerts(env));
      const emails = sentEmails();
      expect(emails).toHaveLength(2);
      expect(emails[0]?.body).toContain("Transfers: 1\nWhen:");
    });
  });

  it("refuses to render a money alert without its project", () => {
    expect(() =>
      adminAlertEmail({
        kind: "money_movement",
        audience: "admin",
        details: {
          organizationName: "Acme",
          project: null,
          actor: null,
          subject: null,
          counts: {
            transfers: 1,
            batches: 0,
            recurringCollections: 0,
            paymentRequestSettlements: 0,
            deposits: 0,
            offramps: 0,
            onramps: 0,
          },
          windowStart: "2026-10-30T10:00:00.000Z",
          windowEnd: "2026-10-30T10:01:00.000Z",
        },
        occurredAt: "2026-10-30T10:01:00.000Z",
        dashboardOrigin: DASHBOARD,
      })
    ).toThrow();
  });

  it("refuses to render a money alert without its counts and window", () => {
    expect(() =>
      adminAlertEmail({
        kind: "money_movement",
        audience: "admin",
        details: { organizationName: "Acme", project: null, actor: null, subject: null },
        occurredAt: "2026-10-30T10:15:00.000Z",
        dashboardOrigin: DASHBOARD,
      })
    ).toThrow();
  });

  it("tells another provider's admins to review the wallet's policy there", () => {
    const email = adminAlertEmail({
      kind: "custody_policy_refused",
      audience: "admin",
      details: {
        organizationName: "Acme",
        project: { id: "prj_1", name: "Treasury", environment: "production" },
        actor: null,
        subject: "Payroll",
        walletId: "privy_wallet_1",
        provider: "privy",
        flow: "recurring_payment",
      },
      occurredAt: "2026-10-30T10:15:00.000Z",
      dashboardOrigin: DASHBOARD,
    });
    expect(email.subject).toBe("Privy policy blocked a recurring payment in Acme");
    expect(email.content.note).toContain(
      "Review this wallet's policy in Privy so it lets SDP sign a recurring payment."
    );
    expect(email.content.note).not.toContain("Program Call");
    expect(email.content.action?.url).toBe(`${DASHBOARD}/dashboard/prj_1/wallets/privy_wallet_1`);
  });

  it("renders no field it was not given", () => {
    const email = adminAlertEmail({
      kind: "money_movement",
      audience: "admin",
      details: {
        organizationName: "Acme",
        project: { id: "prj_1", name: "Treasury", environment: "production" },
        actor: null,
        subject: null,
        counts: {
          transfers: 1,
          batches: 0,
          recurringCollections: 2,
          paymentRequestSettlements: 0,
          deposits: 0,
          offramps: 0,
          onramps: 0,
        },
        windowStart: "2026-10-30T10:00:00.000Z",
        windowEnd: "2026-10-30T10:15:00.000Z",
      },
      occurredAt: "2026-10-30T10:15:00.000Z",
      dashboardOrigin: DASHBOARD,
    });
    expect(email.subject).toBe("New payment activity in Treasury");
    expect(email.content.summary).toBe(
      "3 new payments started in Treasury. The dashboard shows their status."
    );
    expect(email.content.details).toEqual([
      { label: "Organization", value: "Acme" },
      { label: "Project", value: "Treasury" },
      { label: "Network", value: "Mainnet" },
      { label: "Transfers", value: "1" },
      { label: "Recurring payments", value: "2" },
      { label: "When", value: "30 Oct 2026, 10:00 to 10:15 UTC" },
    ]);
    expect(email.content.action?.url).toBe(`${DASHBOARD}/dashboard/prj_1/payments/transactions`);
    expect(email.content.note).toContain("If you did not expect this activity,");
  });

  it.each<[Partial<MoneyMovementCounts>, string, string]>([
    [
      { transfers: 1 },
      "New transfer",
      "A new transfer started in Treasury. The dashboard shows its status.",
    ],
    [
      { transfers: 3 },
      "3 new transfers",
      "3 new transfers started in Treasury. The dashboard shows their status.",
    ],
    [
      { batches: 1 },
      "New batch payout",
      "A new batch payout started in Treasury. The dashboard shows its status.",
    ],
    [
      { recurringCollections: 1 },
      "New recurring payment",
      "A new recurring payment started in Treasury. The dashboard shows its status.",
    ],
    [
      { paymentRequestSettlements: 2 },
      "2 new payments to requests",
      "2 new payments to requests started in Treasury. The dashboard shows their status.",
    ],
    [
      { deposits: 1 },
      "New deposit",
      "A new deposit started in Treasury. The dashboard shows its status.",
    ],
    [
      { offramps: 1 },
      "New off-ramp",
      "A new off-ramp started in Treasury. The dashboard shows its status.",
    ],
  ])("names a payment digest of %o as %s", (only, heading, summary) => {
    const email = adminAlertEmail({
      kind: "money_movement",
      audience: "admin",
      details: {
        organizationName: "Acme",
        project: { id: "prj_1", name: "Treasury", environment: "production" },
        actor: null,
        subject: null,
        counts: {
          transfers: 0,
          batches: 0,
          recurringCollections: 0,
          paymentRequestSettlements: 0,
          deposits: 0,
          offramps: 0,
          onramps: 0,
          ...only,
        },
        windowStart: "2026-10-30T10:00:00.000Z",
        windowEnd: "2026-10-30T10:01:00.000Z",
      },
      occurredAt: "2026-10-30T10:01:00.000Z",
      dashboardOrigin: DASHBOARD,
    });
    expect(email.subject).toBe(`${heading} in Treasury`);
    expect(email.content.heading).toBe(heading);
    expect(email.content.summary).toBe(summary);
  });

  it.each<[AdminAlertDetails["project"], string]>([
    [
      { id: "prj_1", name: "Treasury", environment: "production" },
      "/dashboard/prj_1/settings?tab=members",
    ],
    [null, "/dashboard?return_to=%2Fdashboard%2Fsettings%3Ftab%3Dmembers"],
  ])("links a member alert about project %o to %s", (project, path) => {
    const email = adminAlertEmail({
      kind: "member_joined",
      audience: "admin",
      details: { organizationName: "Acme", project, actor: null, subject: "member@example.com" },
      occurredAt: "2026-10-30T10:15:00.000Z",
      dashboardOrigin: DASHBOARD,
    });
    expect(email.content.action?.url).toBe(`${DASHBOARD}${path}`);
  });
});

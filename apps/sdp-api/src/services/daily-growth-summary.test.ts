import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { getDb } from "@/db/client";
import { createKVStoreSet } from "@/runtime/kv-redis";
import {
  dailyGrowthMessage,
  postDailyGrowthSummary,
  previousUtcDay,
  readDailyGrowth,
} from "@/services/daily-growth-summary";
import { SLACK_COLORS } from "@/services/slack-webhook";
import { env } from "@/test/helpers/env";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";

const WEBHOOK = "https://hooks.slack.com/services/T000/B000/secret";
const NOW = new Date("2026-11-17T15:00:00Z");
const DAY = "2026-11-16";

async function seedUser(id: string, email: string, createdAt: string, status = "active") {
  await getDb(env)
    .prepare("INSERT INTO users (id, email, name, status, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, email, id === "usr_grow_ada" ? "Ada Lovelace" : null, status, createdAt)
    .run();
}

async function seedOrganization(id: string, name: string, createdAt: string, adminId?: string) {
  const db = getDb(env);
  await db
    .prepare(
      "INSERT INTO organizations (id, name, slug, tier, status, created_at) VALUES (?, ?, ?, 'enterprise', 'active', ?)"
    )
    .bind(id, name, id, createdAt)
    .run();
  if (adminId) {
    await db
      .prepare(
        "INSERT INTO organization_members (id, organization_id, user_id, role, status) VALUES (?, ?, ?, 'admin', 'active')"
      )
      .bind(`mem_${id}`, id, adminId)
      .run();
  }
}

describe("daily growth summary", () => {
  let slack: MockInstance<typeof fetch>;

  beforeEach(async () => {
    await seedTestDatabase(env);
    await clearKVStores(env);
    await seedUser("usr_grow_ada", "ada@acme.example", "2026-11-16 09:00:00");
    await seedUser("usr_grow_bob", "bob@other.example", "2026-11-16T23:59:59.000Z");
    await seedUser("usr_grow_old", "old@acme.example", "2026-11-15 23:59:59");
    await seedUser("usr_grow_today", "today@acme.example", "2026-11-17 00:00:00");
    await seedUser("usr_grow_gone", "erased@deleted.invalid", "2026-11-16 10:00:00", "deleted");
    await seedOrganization(
      "org_grow_acme",
      "Acme <!channel>",
      "2026-11-16 09:01:00",
      "usr_grow_ada"
    );
    await seedOrganization("org_grow_old", "Old Co", "2026-11-15 12:00:00");
    env.SDP_REQUESTS_SLACK_WEBHOOK_URL = WEBHOOK;
    const realFetch = globalThis.fetch;
    slack = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) =>
        String(input) === WEBHOOK ? new Response("ok") : realFetch(input, init)
      );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    env.SDP_REQUESTS_SLACK_WEBHOOK_URL = undefined;
    await clearKVStores(env);
  });

  function posts(): string[] {
    return slack.mock.calls
      .filter(([url]) => String(url) === WEBHOOK)
      .map(([, init]) => String(init?.body));
  }

  it("summarizes the UTC day before now", () => {
    expect(previousUtcDay(NOW)).toBe(DAY);
    expect(previousUtcDay(new Date("2026-03-01T00:30:00Z"))).toBe("2026-02-28");
  });

  it("reads the day's organizations and signups, each signup's organization, and the totals around them", async () => {
    await seedUser("usr_grow_li", "li@acme.example", "2026-11-16 11:00:00");
    await getDb(env)
      .prepare(
        "INSERT INTO organization_members (id, organization_id, user_id, role, status, created_at) VALUES ('mem_grow_li', 'org_grow_acme', 'usr_grow_li', 'admin', 'active', '2999-01-01 00:00:00')"
      )
      .run();
    await getDb(env)
      .prepare(
        `UPDATE organizations SET mainnet_requested_at = ?, mainnet_requested_by_user_id = ?,
                jurisdiction_country_code = 'SG', terms_accepted_version = '2026-11-03'
          WHERE id = ?`
      )
      .bind("2026-11-12T08:00:00.000Z", "usr_grow_old", "org_grow_old")
      .run();

    const growth = await readDailyGrowth(env, DAY);
    expect(growth.organizations).toEqual([
      { id: "org_grow_acme", name: "Acme <!channel>", adminEmail: "ada@acme.example" },
    ]);
    expect(growth.signups).toEqual([
      {
        email: "ada@acme.example",
        name: "Ada Lovelace",
        organization: { name: "Acme <!channel>", relation: "created" },
      },
      {
        email: "li@acme.example",
        name: null,
        organization: { name: "Acme <!channel>", relation: "joined" },
      },
      { email: "bob@other.example", name: null, organization: null },
    ]);
    expect(growth.previousDay).toEqual({ organizations: 1, signups: 1 });
    expect(growth.lastSevenDays).toEqual({ organizations: 2, signups: 4, mainnetRequests: 1 });
  });

  it("uses half-open UTC days for listings and totals across stored offsets", async () => {
    const fixtures = [
      { key: "start", name: "At start", createdAt: "2026-11-15T20:00:00-04:00" },
      { key: "end", name: "At end", createdAt: "2026-11-16T22:00:00-02:00" },
      { key: "previous", name: "Previous UTC day", createdAt: "2026-11-16T00:30:00+01:00" },
      { key: "bad", name: "Unreadable clock", createdAt: "2026-11-16 99:00:00" },
    ];
    for (const { key, name, createdAt } of fixtures) {
      const user = `usr_grow_${key}`;
      await seedUser(user, `${key}@other.example`, createdAt);
      await seedOrganization(`org_grow_${key}`, name, createdAt, user);
    }
    await seedOrganization("org_before_week", "Before week", "2026-11-09 00:00:00");
    const requests = [
      ["org_before_week", "2026-11-09T23:00:00-01:00"],
      ["org_grow_end", "2026-11-16T22:00:00-02:00"],
    ] as const;
    for (const [id, requestedAt] of requests) {
      await getDb(env)
        .prepare(
          `UPDATE organizations SET mainnet_requested_at = ?,
                  mainnet_requested_by_user_id = 'usr_grow_old',
                  jurisdiction_country_code = 'SG', terms_accepted_version = '2026-11-03'
            WHERE id = ?`
        )
        .bind(requestedAt, id)
        .run();
    }

    const growth = await readDailyGrowth(env, DAY);

    expect(growth.organizations).toEqual([
      { id: "org_grow_start", name: "At start", adminEmail: "start@other.example" },
      { id: "org_grow_acme", name: "Acme <!channel>", adminEmail: "ada@acme.example" },
    ]);
    expect(growth.signups.map(({ email }) => email)).toEqual([
      "start@other.example",
      "ada@acme.example",
      "bob@other.example",
    ]);
    expect(growth.signups[0]?.organization).toEqual({ name: "At start", relation: "created" });
    expect(growth.previousDay).toEqual({ organizations: 2, signups: 2 });
    expect(growth.lastSevenDays).toEqual({ organizations: 4, signups: 5, mainnetRequests: 1 });
  });

  it("attributes organizations using the earliest readable membership instant", async () => {
    await seedUser("usr_grow_li", "li@acme.example", "2026-11-16 11:00:00");
    const db = getDb(env);
    await db
      .prepare("UPDATE organization_members SET created_at = ? WHERE id = 'mem_org_grow_acme'")
      .bind("2026-11-16T01:00:00+01:00")
      .run();
    await db
      .prepare(
        `INSERT INTO organization_members (id, organization_id, user_id, role, status, created_at)
         VALUES ('mem_grow_li', 'org_grow_acme', 'usr_grow_li', 'admin', 'active', ?),
                ('mem_grow_bob', 'org_grow_acme', 'usr_grow_bob', 'admin', 'active', ?)`
      )
      .bind("2026-11-16 00:00:01", "2026-11-16 99:00:00")
      .run();

    const growth = await readDailyGrowth(env, DAY);

    expect(growth.organizations[0]?.adminEmail).toBe("ada@acme.example");
    expect(
      growth.signups.map(({ email, organization }) => [email, organization?.relation])
    ).toEqual([
      ["ada@acme.example", "created"],
      ["li@acme.example", "joined"],
      ["bob@other.example", undefined],
    ]);
  });

  it("escapes names, caps each list, and shows the change from the day before", () => {
    const message = dailyGrowthMessage({
      day: DAY,
      organizations: [{ id: "org_1", name: "Acme <!channel>", adminEmail: null }],
      signups: Array.from({ length: 20 }, (_, index) => ({
        email: `u${index}@x.example`,
        name: null,
        organization: null,
      })),
      previousDay: { organizations: 3, signups: 20 },
      lastSevenDays: { organizations: 9, signups: 41, mainnetRequests: 1 },
    });
    expect(message.attachments[0].color).toBe(SLACK_COLORS.daily);
    const body = JSON.stringify(message);
    expect(body).not.toContain("<!channel>");
    expect(body).toContain("*Acme &lt;!channel&gt;*");
    expect(body).toContain("_…and 5 more_");
    expect(body).toContain("*1*  ↓ 2 vs Sun");
    expect(body).toContain("*20*  same as Sun");
    expect(body).toContain("*41* signups · *1* mainnet request ·");
    expect(body).toContain("u0@x.example · _no organization yet_");
    expect(message.text).toBe("SDP daily: 1 new organization, 20 signups on Mon 16 Nov");
  });

  it("keeps a list of long lines inside Slack's limit, with its closing count", () => {
    const long = "n".repeat(120);
    const message = dailyGrowthMessage({
      day: DAY,
      organizations: [],
      signups: Array.from({ length: 15 }, (_, index) => ({
        email: `${long}${index}@x.example`,
        name: long,
        organization: { name: long, relation: "joined" },
      })),
      previousDay: { organizations: 0, signups: 0 },
      lastSevenDays: { organizations: 0, signups: 15, mainnetRequests: 0 },
    });
    const signups = message.attachments[0].blocks.at(-1);
    if (signups?.type !== "section" || !signups.text) throw new Error("signups section");
    expect(signups.text.text.length).toBeLessThanOrEqual(3000);
    expect(signups.text.text).toMatch(/_…and \d+ more_$/);
  });

  it("lets a later slot post when a slot died holding the day", async () => {
    await createKVStoreSet(env).cache.compareAndSet(
      `slack-daily-growth:${DAY}`,
      null,
      "working:dead",
      {
        expirationTtl: 1,
      }
    );
    await expect(postDailyGrowthSummary(env, NOW)).resolves.toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await expect(postDailyGrowthSummary(env, NOW)).resolves.toBe(true);
    expect(posts()).toHaveLength(1);
  });

  it("posts the day once, however many slots fire", async () => {
    await expect(postDailyGrowthSummary(env, NOW)).resolves.toBe(true);
    await expect(postDailyGrowthSummary(env, NOW)).resolves.toBe(false);
    const [posted, ...others] = posts();
    expect(others).toHaveLength(0);
    expect(posted).toContain("SDP daily: 1 new organization, 2 signups on Mon 16 Nov");
    expect(posted).toContain("Ada Lovelace · ada@acme.example · _created Acme &lt;!channel&gt;_");
    expect(posted).not.toContain("old@acme.example");
  });

  it("lets a later slot retry a post that failed", async () => {
    slack.mockImplementationOnce(async () => new Response("no_service", { status: 404 }));
    await expect(postDailyGrowthSummary(env, NOW)).rejects.toThrow("status 404");
    await expect(postDailyGrowthSummary(env, NOW)).resolves.toBe(true);
    expect(posts()).toHaveLength(2);
  });

  it("posts nothing without the webhook", async () => {
    env.SDP_REQUESTS_SLACK_WEBHOOK_URL = undefined;
    await expect(postDailyGrowthSummary(env, NOW)).resolves.toBe(false);
    expect(posts()).toHaveLength(0);
  });
});

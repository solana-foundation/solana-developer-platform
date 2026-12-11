import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDb } from "@/db/client";
import { app } from "@/index";
import { testApiKey } from "@/test/helpers/api-keys";
import { env } from "@/test/helpers/env";
import { type SeededApiKey, seedApiKeyRow, seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores, readRateLimitCount, seedRateLimit } from "@/test/mocks/kv";

const TEST_ORG_ID = "org_places_test";
const TEST_API_KEY = testApiKey("key_places_test");

const ACTOR_COUNTER = `metered:places:org:${TEST_ORG_ID}:key:${TEST_API_KEY.id}`;
const ORG_COUNTER = `metered:places:org:${TEST_ORG_ID}`;

function cachedKey(grants: SeededApiKey["grants"]): SeededApiKey {
  return {
    id: TEST_API_KEY.id,
    organizationId: TEST_ORG_ID,
    projectId: "prj_places_test",
    grants,
    environment: "sandbox",
    allowedIps: null,
    status: "active",
    expiresAt: null,
  };
}

async function seedKey(grants: SeededApiKey["grants"]): Promise<void> {
  await seedApiKeyRow(env, TEST_API_KEY, cachedKey(grants));
}

async function requestAutocomplete(): Promise<Response> {
  return await app.request(
    "/v1/places/autocomplete",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${TEST_API_KEY.raw}`,
      },
      body: JSON.stringify({ input: "1 Main St", sessionToken: "test-session-token" }),
    },
    env
  );
}

describe("Places routes — metered quota", () => {
  beforeEach(async () => {
    await seedTestDatabase(env);
    await getDb(env)
      .prepare(
        "INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, 'Places', 'places-test', 'individual', 'active')"
      )
      .bind(TEST_ORG_ID)
      .run();
  });

  afterEach(async () => {
    await clearKVStores(env);
  });

  it("does not charge quota counters for callers the permission gate rejects", async () => {
    await seedKey(["counterparties.read"]);

    const res = await requestAutocomplete();

    expect(res.status).toBe(403);
    expect(await readRateLimitCount(env, ACTOR_COUNTER)).toBe(0);
    expect(await readRateLimitCount(env, ORG_COUNTER)).toBe(0);
  });

  it("429s an authorized caller once the actor quota is exhausted", async () => {
    await seedKey(["counterparties.manage"]);
    await seedRateLimit(env, ACTOR_COUNTER, 120);

    const res = await requestAutocomplete();

    expect(res.status).toBe(429);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("RATE_LIMITED");
  });

  it("429s an authorized caller once the org-wide quota is exhausted", async () => {
    await seedKey(["counterparties.manage"]);
    await seedRateLimit(env, ORG_COUNTER, 600);

    const res = await requestAutocomplete();

    expect(res.status).toBe(429);
  });
});

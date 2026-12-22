import type { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALL_API_KEY_GRANTS } from "@/test/fixtures/api-keys";
import { env } from "@/test/helpers/env";
import { type MiddlewareTestKv, middlewareTestApp } from "@/test/helpers/middleware-app";
import { clearKVStores, readRateLimitCount, seedRateLimit } from "@/test/mocks/kv";
import type { Env } from "@/types/env";
import { meteredQuota } from "./metered-quota";
import { API_KEY_MAX_REQUESTS, enforceRateLimit } from "./rate-limit";

const ORG_ID = "org_metered_quota_test";
const QUOTA = { name: "test-op", actorMax: 3, orgMax: 5 };

const ORG_SCOPE = `metered:${QUOTA.name}:org:${ORG_ID}`;

type Actor = { kind: "key"; id: string } | { kind: "user"; id: string };

function apiKeyContext(keyId: string) {
  return {
    id: keyId,
    organizationId: ORG_ID,
    projectId: "prj_metered_quota_test",
    grants: ALL_API_KEY_GRANTS,
    environment: "sandbox" as const,
    walletAccess: { scope: "all" } as const,
  };
}

function clerkContext(userId: string) {
  return {
    userId,
    organizationId: ORG_ID,
    role: "admin" as const,
    clerkUserId: `clerk_${userId}`,
    clerkOrgId: "clerk_org_metered",
    email: null,
    orgSlug: null,
  };
}

function createQuotaApp({ actor, kv = "store" }: { actor: Actor; kv?: MiddlewareTestKv }) {
  const app = middlewareTestApp(kv);

  app.use("*", async (c, next) => {
    if (actor.kind === "key") {
      c.set("apiKey", apiKeyContext(actor.id));
      await enforceRateLimit(c, actor.id, API_KEY_MAX_REQUESTS);
    } else {
      c.set("clerk", clerkContext(actor.id));
    }
    await next();
  });

  app.use("*", meteredQuota(QUOTA));
  app.get("/op", (c) => c.json({ ok: true }));
  return app;
}

async function requestOp(app: Hono<{ Bindings: Env }>): Promise<Response> {
  return await app.request("/op", {}, env);
}

function expectQuota(res: Response, limit: number, remaining: number) {
  expect(res.headers.get("X-RateLimit-Limit")).toBe(String(limit));
  expect(res.headers.get("X-RateLimit-Remaining")).toBe(String(remaining));
  expect(res.headers.get("X-RateLimit-Reset")).toBe("1767225660");
  expect(res.headers.get("Retry-After")).toBe(res.status === 429 ? "30" : null);
}

describe("meteredQuota", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:30.000Z"));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await clearKVStores(env);
  });

  it("admits under both quotas and charges the actor and org counters", async () => {
    const app = createQuotaApp({ actor: { kind: "key", id: "key_a" } });

    const res = await requestOp(app);

    expect(res.status).toBe(200);
    expectQuota(res, QUOTA.actorMax, 2);
    expect(await readRateLimitCount(env, `${ORG_SCOPE}:key:key_a`)).toBe(1);
    expect(await readRateLimitCount(env, ORG_SCOPE)).toBe(1);
  });

  it("keeps the general key quota when other operations have nearly exhausted it", async () => {
    await seedRateLimit(env, "key_a", API_KEY_MAX_REQUESTS - 2);
    const app = createQuotaApp({ actor: { kind: "key", id: "key_a" } });

    const res = await requestOp(app);
    expect(res.status).toBe(200);
    expectQuota(res, API_KEY_MAX_REQUESTS, 1);
  });

  it("reports the smaller limit on a tie, then the shared pool as other keys spend it", async () => {
    const a = createQuotaApp({ actor: { kind: "key", id: "key_a" } });
    const b = createQuotaApp({ actor: { kind: "key", id: "key_b" } });
    await seedRateLimit(env, ORG_SCOPE, 2);

    const first = await requestOp(a);
    expect(first.status).toBe(200);
    expectQuota(first, QUOTA.actorMax, 2);

    const second = await requestOp(b);
    expect(second.status).toBe(200);
    expectQuota(second, QUOTA.orgMax, 1);

    const last = await requestOp(a);
    expect(last.status).toBe(200);
    expectQuota(last, QUOTA.orgMax, 0);
  });

  it("isolates actor quotas: one exhausted actor does not block another", async () => {
    await seedRateLimit(env, `${ORG_SCOPE}:key:key_a`, QUOTA.actorMax);

    const blocked = await requestOp(createQuotaApp({ actor: { kind: "key", id: "key_a" } }));
    const allowed = await requestOp(createQuotaApp({ actor: { kind: "key", id: "key_b" } }));

    expect(blocked.status).toBe(429);
    expectQuota(blocked, QUOTA.actorMax, 0);
    expect(allowed.status).toBe(200);
  });

  it("does not charge the org pool for requests the actor quota rejected", async () => {
    await seedRateLimit(env, `${ORG_SCOPE}:key:key_a`, QUOTA.actorMax);

    const res = await requestOp(createQuotaApp({ actor: { kind: "key", id: "key_a" } }));

    expect(res.status).toBe(429);
    expect(await readRateLimitCount(env, ORG_SCOPE)).toBe(0);
  });

  it("reports the rejecting org even when the actor just used its last slot", async () => {
    await seedRateLimit(env, ORG_SCOPE, QUOTA.orgMax);
    await seedRateLimit(env, `${ORG_SCOPE}:key:key_fresh`, QUOTA.actorMax - 1);

    const res = await requestOp(createQuotaApp({ actor: { kind: "key", id: "key_fresh" } }));

    expect(res.status).toBe(429);
    expectQuota(res, QUOTA.orgMax, 0);
    expect(await res.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
    expect(await readRateLimitCount(env, ORG_SCOPE)).toBe(QUOTA.orgMax);
    expect(await readRateLimitCount(env, `${ORG_SCOPE}:key:key_fresh`)).toBe(QUOTA.actorMax);
  });

  it("keys dashboard actors by user id", async () => {
    await seedRateLimit(env, `${ORG_SCOPE}:user:usr_1`, QUOTA.actorMax);

    const blocked = await requestOp(createQuotaApp({ actor: { kind: "user", id: "usr_1" } }));
    const allowed = await requestOp(createQuotaApp({ actor: { kind: "user", id: "usr_2" } }));

    expect(blocked.status).toBe(429);
    expectQuota(blocked, QUOTA.actorMax, 0);
    expect(allowed.status).toBe(200);
    expectQuota(allowed, QUOTA.actorMax, 2);
  });

  it("fails closed with a 503 when the counter store errors", async () => {
    const res = await requestOp(
      createQuotaApp({ actor: { kind: "key", id: "key_a" }, kv: "unavailable" })
    );

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: "SERVICE_UNAVAILABLE" } });
  });

  it("fails closed with a 503 when no counter store is bound", async () => {
    const res = await requestOp(
      createQuotaApp({ actor: { kind: "key", id: "key_a" }, kv: "none" })
    );

    expect(res.status).toBe(503);
  });
});

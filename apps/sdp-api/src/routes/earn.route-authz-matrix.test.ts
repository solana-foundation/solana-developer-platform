import assert from "node:assert/strict";
import { type Action, actionsInModule, grantsCoverAction } from "@sdp/types/actions";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { app } from "@/index";
import { HUMAN_SESSION_REQUIRED_MESSAGE } from "@/middleware/human-session";
import { earnRoutes } from "@/routes/earn";
import { type EarnAuthzTenant, seedEarnApiKey, seedEarnAuthzTenant } from "@/test/helpers/earn";
import { env } from "@/test/helpers/env";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";

const CUSTOMER_TOTALS_ROUTE = "GET /customer-totals";

/** Every mounted Earn route declares its one action. */
const EARN_ROUTE_ACTIONS = {
  "GET /discovery": "earn.read",
  "GET /deposit-eligibility": "earn.read",
  "GET /positions": "earn.read",
  "GET /positions/:positionId": "earn.read",
  "PUT /customer-reference": "earn.manage",
  [CUSTOMER_TOTALS_ROUTE]: "earn.read",
  "GET /customers": "earn.read",
  "POST /deposit": "earn.execute",
  "POST /withdraw": "earn.execute",
  "GET /onboarding/wisdomtree/forms/:entityType": "earn.read",
  "GET /onboarding/wisdomtree/:counterpartyId": "earn.read",
  "POST /onboarding/wisdomtree/:counterpartyId": "earn.execute",
  "POST /onboarding/wisdomtree/:counterpartyId/corrections/:reasonId": "earn.execute",
  "POST /onboarding/wisdomtree/:counterpartyId/documents": "earn.execute",
  "POST /onboarding/wisdomtree/:counterpartyId/wallets": "earn.execute",
} as const satisfies Record<string, Action>;

/** Routes that refuse every API key, each with a body its validation accepts. */
const DASHBOARD_ROUTE_BODIES = new Map<string, Record<string, unknown>>([
  [
    "PUT /customer-reference",
    { ownerAddress: "11111111111111111111111111111111", reference: "customer_1" },
  ],
  [CUSTOMER_TOTALS_ROUTE, {}],
  ["GET /customers", {}],
]);

const EARN_ACTIONS = actionsInModule("earn");

const errorBodySchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

let ipCounter = 0;

function uniqueClientIp(): string {
  ipCounter += 1;
  return `10.0.${Math.floor(ipCounter / 256) % 256}.${ipCounter % 256}`;
}

function extractRoutes(router: typeof earnRoutes): string[] {
  const routes = router.routes
    .map((route) => `${route.method.toUpperCase()} ${route.path}`)
    .filter((route) => !route.startsWith("ALL "));
  return Array.from(new Set(routes)).sort();
}

function requestPath(route: string): {
  method: string;
  path: string;
} {
  const [method, path] = route.split(" ") as [string, string];
  return {
    method,
    path: `/v1/earn${path.replace(/:[A-Za-z]+/g, "id-probe")}`,
  };
}

function requestAsKey(
  route: string,
  rawKey: string,
  extraHeaders: Record<string, string>,
  body: Record<string, unknown> = {}
) {
  const { method, path } = requestPath(route);
  return app.request(
    path,
    {
      method,
      headers: {
        Authorization: `Bearer ${rawKey}`,
        "x-forwarded-for": uniqueClientIp(),
        ...(method === "GET" ? {} : { "Content-Type": "application/json" }),
        ...extraHeaders,
      },
      body: method === "GET" ? undefined : JSON.stringify(body),
    },
    env
  );
}

function requestAsClerk(route: string, token: string, projectId: string) {
  const { method, path } = requestPath(route);
  return app.request(
    path,
    {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "x-project-id": projectId,
        "x-forwarded-for": uniqueClientIp(),
        ...(method === "GET" ? {} : { "Content-Type": "application/json" }),
      },
      ...(method === "GET" ? {} : { body: "{}" }),
    },
    env
  );
}

function requestAnonymously(route: string) {
  const { method, path } = requestPath(route);
  return app.request(
    path,
    {
      method,
      headers: {
        "x-forwarded-for": uniqueClientIp(),
        ...(method === "GET" ? {} : { "Content-Type": "application/json" }),
      },
      ...(method === "GET" ? {} : { body: "{}" }),
    },
    env
  );
}

const ROUTES = Object.keys(EARN_ROUTE_ACTIONS).sort();

const ACTION_BY_ROUTE: ReadonlyMap<string, Action> = new Map(Object.entries(EARN_ROUTE_ACTIONS));

function actionFor(route: string): Action {
  const action = ACTION_BY_ROUTE.get(route);
  assert(action);
  return action;
}

function grantSetId(grants: readonly Action[]): string {
  return grants.length === 0
    ? "none"
    : grants
        .map((grant) => grant.replace(".", "_"))
        .sort()
        .join("__");
}

/** Every Earn action except the ones that would cover `action`. */
function earnGrantsWithout(action: Action): Action[] {
  return EARN_ACTIONS.filter((grant) => !grantsCoverAction([grant], action));
}

const GRANT_SETS = new Map<string, readonly Action[]>();

GRANT_SETS.set(grantSetId(EARN_ACTIONS), EARN_ACTIONS);
for (const action of EARN_ACTIONS) {
  GRANT_SETS.set(grantSetId([action]), [action]);
  GRANT_SETS.set(grantSetId(earnGrantsWithout(action)), earnGrantsWithout(action));
}

let tenant: EarnAuthzTenant;

const rawKeyBySet = new Map<string, string>();

beforeEach(async () => {
  await seedTestDatabase(env);
  await clearKVStores(env);
  tenant = await seedEarnAuthzTenant(env, "matrix", { environment: "sandbox" });
  rawKeyBySet.clear();
  for (const [setId, grants] of GRANT_SETS) {
    const key = await seedEarnApiKey(env, tenant, {
      id: `key_matrix_${setId}`,
      environment: "sandbox",
      grants: [...grants],
    });
    rawKeyBySet.set(setId, key.raw);
  }
});

describe("earn route inventory", () => {
  it("declares every live route in the scope table (a new route fails until added)", () => {
    expect(extractRoutes(earnRoutes)).toEqual(ROUTES);
  });
});

describe("credential conformance", () => {
  it.each(ROUTES.map((route) => ({ route })))(
    "$route refuses an anonymous caller before its handler",
    async ({ route }) => {
      const res = await requestAnonymously(route);
      expect(res.status, route).toBe(401);
      const body = errorBodySchema.parse(await res.json());
      expect(body.error.code, route).toBe("UNAUTHORIZED");
      expect(body.error.message.toLowerCase(), route).toContain("api key");
    }
  );
});

describe("action conformance: each route needs exactly its declared action", () => {
  it.each(ROUTES.map((route) => ({ route, action: actionFor(route) })))(
    "$route refuses a key holding every Earn action except $action",
    async ({ route, action }) => {
      const raw = rawKeyBySet.get(grantSetId(earnGrantsWithout(action)));
      assert(raw);
      const res = await requestAsKey(route, raw, {});
      expect(res.status).toBe(403);
      const body = errorBodySchema.parse(await res.json());
      if (route === CUSTOMER_TOTALS_ROUTE) {
        // The session gate runs before the action check.
        expect(body.error).toEqual({ code: "FORBIDDEN", message: HUMAN_SESSION_REQUIRED_MESSAGE });
        return;
      }
      expect(body.error.code).toBe("INSUFFICIENT_PERMISSIONS");
      expect(body.error.message).toBe(`Missing action: ${action}`);
    }
  );
  it.each(ROUTES.filter((route) => !DASHBOARD_ROUTE_BODIES.has(route)).map((route) => ({ route })))(
    "$route accepts its declared action alone (the table is exact, not merely sufficient)",
    async ({ route }) => {
      const raw = rawKeyBySet.get(grantSetId([actionFor(route)]));
      assert(raw, "Expected seeded API key");
      const res = await requestAsKey(route, raw, {});
      expect(res.status, `${route} still refused with its declared action`).not.toBe(403);
    }
  );
  it.each([...DASHBOARD_ROUTE_BODIES])(
    "%s refuses an API key that holds its action",
    async (route, body) => {
      const raw = rawKeyBySet.get(grantSetId([actionFor(route)]));
      assert(raw);
      const res = await requestAsKey(route, raw, {}, body);
      expect(res.status).toBe(403);
      expect(errorBodySchema.parse(await res.json()).error).toEqual({
        code: "FORBIDDEN",
        message:
          route === CUSTOMER_TOTALS_ROUTE
            ? HUMAN_SESSION_REQUIRED_MESSAGE
            : "Dashboard session required",
      });
    }
  );
  it("refuses API keys on the dashboard customer list with earn.read, before reading the query", async () => {
    const raw = rawKeyBySet.get(grantSetId(["earn.read"]));
    assert(raw);
    const res = await app.request(
      "/v1/earn/customers?pageSize=0",
      { headers: { Authorization: `Bearer ${raw}` } },
      env
    );
    expect(res.status).toBe(403);
    expect(errorBodySchema.parse(await res.json()).error.message).toBe(
      "Dashboard session required"
    );
  });
  it("an earn.read-only key cannot reach any money route", async () => {
    const raw = rawKeyBySet.get(grantSetId(["earn.read"]));
    assert(raw, "Expected seeded API key");
    const moneyRoutes = ROUTES.filter((route) => actionFor(route) === "earn.execute");
    expect(moneyRoutes.length).toBeGreaterThan(0);
    for (const route of moneyRoutes) {
      const res = await requestAsKey(route, raw, {});
      expect(res.status, route).toBe(403);
      const body = errorBodySchema.parse(await res.json());
      expect(body.error.code, route).toBe("INSUFFICIENT_PERMISSIONS");
    }
  });
});

describe("Clerk callers are membership-checked, per route (EARN-027)", () => {
  it("a member project header is honored (never the membership 403)", async () => {
    for (const route of ROUTES) {
      const res = await requestAsClerk(route, tenant.token, tenant.project.id);
      if (res.status !== 403) continue;
      const body = errorBodySchema.parse(await res.json());
      expect(
        body.error.message,
        `${route} answered the membership 403 for a project the user belongs to`
      ).not.toContain("not accessible");
    }
  });
});

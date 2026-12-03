import { actionsInModule } from "@sdp/types/actions";
import { isModuleInPrivatePreview, SDP_MODULE_MATURITY } from "@sdp/types/release-channels";
import { inspectRoutes } from "hono/dev";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import { app } from "@/index";
import { routeOwnerOf } from "@/routes/route-modules";
import { type EarnAuthzTenant, seedEarnApiKey, seedEarnAuthzTenant } from "@/test/helpers/earn";
import { env as baseEnv } from "@/test/helpers/env";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";
import type { Env } from "@/types/env";

/**
 * Earn on a `stable` deployment is a private preview (ADR 0005): every route the inventory files
 * under Earn refuses an organization that is not allowlisted, with the release channel's own
 * refusal, for an API key and a dashboard session alike, and a revocation applies on the next
 * request. Built from the live route table, so a new Earn route is covered without editing this.
 */

const stableEnv: Env = { ...baseEnv, SDP_RELEASE_CHANNEL: "stable", TRUST_PROXY_HEADERS: "true" };

const refusalSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const MODULE_REFUSAL = "The earn module is not available in this release channel.";

/** Every Earn-owned endpoint, as `METHOD /concrete/path`. */
const EARN_ROUTES = [
  ...new Set(
    inspectRoutes(app)
      .filter(({ isMiddleware, method }) => !isMiddleware && method !== "ALL")
      .filter(({ path }) => routeOwnerOf(path) === "earn")
      .map(({ method, path }) => `${method} ${path.replace(/:[A-Za-z0-9_]+/g, "id-probe")}`)
  ),
].sort();

let client = 0;
function clientIp(): string {
  client += 1;
  return `10.7.${client >> 8}.${client & 255}`;
}

function call(route: string, headers: Record<string, string>, env: Env) {
  const [method, path] = route.split(" ") as [string, string];
  const requestHeaders: Record<string, string> = { "x-forwarded-for": clientIp(), ...headers };
  const init: RequestInit = { method, headers: requestHeaders };
  if (method !== "GET" && method !== "DELETE") {
    requestHeaders["Content-Type"] = "application/json";
    init.body = "{}";
  }
  return app.request(path, init, env);
}

async function isModuleRefusal(response: Response): Promise<boolean> {
  if (response.status !== 403) return false;
  const parsed = refusalSchema.safeParse(await response.json());
  return parsed.success && parsed.data.error.message === MODULE_REFUSAL;
}

async function setPreviewModules(organizationId: string, previewModules: string[] | null) {
  await getDb(stableEnv)
    .prepare(
      `UPDATE organizations
       SET settings = (COALESCE(NULLIF(settings, ''), '{}')::jsonb - 'previewModules'
                       || COALESCE(?::jsonb, '{}'::jsonb))::text
       WHERE id = ?`
    )
    .bind(previewModules === null ? null : JSON.stringify({ previewModules }), organizationId)
    .run();
}

let tenant: EarnAuthzTenant;
let apiKey: string;

beforeEach(async () => {
  await seedTestDatabase(stableEnv);
  await clearKVStores(stableEnv);
  tenant = await seedEarnAuthzTenant(stableEnv, "preview", { environment: "sandbox" });
  const key = await seedEarnApiKey(stableEnv, tenant, {
    id: "key_preview_all_earn",
    environment: "sandbox",
    grants: actionsInModule("earn"),
  });
  apiKey = key.raw;
});

function asKey(route: string, env: Env = stableEnv) {
  return call(route, { Authorization: `Bearer ${apiKey}` }, env);
}

function asSession(route: string, env: Env = stableEnv) {
  return call(
    route,
    { Authorization: `Bearer ${tenant.token}`, "x-project-id": tenant.project.id },
    env
  );
}

/** The routes a request refused with the module refusal. */
async function refused(
  send: (route: string) => Response | Promise<Response>
): Promise<{ refused: string[]; served: string[] }> {
  const result = { refused: [] as string[], served: [] as string[] };
  for (const route of EARN_ROUTES) {
    const response = await send(route);
    ((await isModuleRefusal(response)) ? result.refused : result.served).push(
      `${route} -> ${response.status}`
    );
  }
  return result;
}

describe("Earn private preview on a stable deployment", () => {
  it("is a beta module, so a stable deployment serves it only as a preview", () => {
    expect(SDP_MODULE_MATURITY.earn).toBe("beta");
    expect(isModuleInPrivatePreview("stable", "earn")).toBe(true);
    expect(EARN_ROUTES.length).toBeGreaterThan(10);
  });

  it("refuses every Earn route to an organization with no allowlist", async () => {
    expect((await refused(asKey)).served).toEqual([]);
    expect((await refused(asSession)).served).toEqual([]);
  });

  it("refuses every Earn route to an allowlist that names another module", async () => {
    await setPreviewModules(tenant.org.id, ["dvp"]);
    expect((await refused(asKey)).served).toEqual([]);
    expect((await refused(asSession)).served).toEqual([]);
  });

  it("lets an allowlisted organization past the gate on every Earn route", async () => {
    await setPreviewModules(tenant.org.id, ["earn"]);
    for (const send of [asKey, asSession]) {
      const result = await refused(send);
      expect(result.refused).toEqual([]);
      // Past the gate means authenticated too: a 401 would hide a refusal behind auth.
      expect(result.served.filter((line) => line.endsWith("-> 401"))).toEqual([]);
    }
  });

  it("applies a revocation on the very next request", async () => {
    const route = "GET /v1/earn/discovery";
    await setPreviewModules(tenant.org.id, ["earn"]);
    expect(await isModuleRefusal(await asKey(route))).toBe(false);
    await setPreviewModules(tenant.org.id, null);
    expect(await isModuleRefusal(await asKey(route))).toBe(true);
    expect(await isModuleRefusal(await asSession(route))).toBe(true);
  });

  it("changes nothing where the release channel already runs Earn", async () => {
    const experimental: Env = { ...stableEnv, SDP_RELEASE_CHANNEL: "experimental" };
    expect(await isModuleRefusal(await asKey("GET /v1/earn/discovery", experimental))).toBe(false);
  });
});

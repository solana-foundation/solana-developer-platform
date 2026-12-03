import {
  isModuleInPrivatePreview,
  SDP_MODULES,
  SDP_RAMP_PROVIDER_MATURITY,
  SDP_RELEASE_CHANNEL_NAMES,
  SDP_RELEASE_CHANNELS,
} from "@sdp/types/release-channels";
import { inspectRoutes } from "hono/dev";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp } from "@/app";
import { routeOwnerOf as ownerOf, ROUTE_OWNERS } from "@/routes/route-modules";
import { env as baseEnv } from "@/test/helpers/env";

function registeredRoutes() {
  const app = createApp({
    rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY,
  });
  const routes = new Map<string, { method: string; path: string }>();
  for (const { method, path, isMiddleware } of inspectRoutes(app)) {
    // `.all()` endpoints count; `.use()` middleware (auth, gates, limits) does not.
    if (!isMiddleware) routes.set(`${method} ${path}`, { method, path });
  }
  return { app, routes: [...routes.values()] };
}

/** The error envelope a refused request answers with. */
const refusalBodySchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

/** `ALL` endpoints answer any method; GET stands in for them. */
function probeMethod(method: string): string {
  return method === "ALL" ? "GET" : method;
}

/** A concrete URL for a route pattern: every param and wildcard gets a placeholder. */
function concretePath(path: string): string {
  return path.replace(/:[A-Za-z0-9_]+(\{[^}]*\})?\??/g, "x1").replace(/\*/g, "x1");
}

describe("API route ownership", () => {
  const { app, routes } = registeredRoutes();

  it("files every registered route under a module or core", () => {
    const unowned = routes.filter(({ path }) => ownerOf(path) === undefined);
    expect(unowned.map(({ method, path }) => `${method} ${path}`)).toEqual([]);
  });

  it("lists every route with its owner", () => {
    const owners = routes.map(({ method, path }) => `${ownerOf(path)} ${method} ${path}`).sort();
    expect(owners).toMatchSnapshot();
  });

  it("files every route pattern against a route that exists", () => {
    const unused = ROUTE_OWNERS.filter(
      ([pattern]) => !routes.some(({ path }) => pattern.test(path))
    );
    expect(unused.map(([pattern]) => String(pattern))).toEqual([]);
  });

  for (const releaseChannel of SDP_RELEASE_CHANNEL_NAMES) {
    const excluded = SDP_MODULES.filter(
      (module) => !SDP_RELEASE_CHANNELS[releaseChannel].includes(module)
    );
    const cut = routes.filter(({ path }) => {
      const owner = ownerOf(path);
      return owner !== undefined && owner !== "core" && excluded.includes(owner);
    });
    if (cut.length === 0) continue;

    it(`${releaseChannel}: refuses every route of a module it leaves out`, async () => {
      let client = 0;
      const env = {
        ...baseEnv,
        SDP_RELEASE_CHANNEL: releaseChannel,
        TRUST_PROXY_HEADERS: "true",
        PRIVATE_CHANNELS_ENABLED: "true",
        HELIUS_RINGS_ENABLED: "true",
      };
      const served: string[] = [];
      for (const { method, path } of cut) {
        client += 1;
        const response = await app.request(
          concretePath(path),
          // A distinct client per request, so the anonymous rate limit never answers instead.
          {
            method: probeMethod(method),
            headers: { "x-forwarded-for": `10.1.${client >> 8}.${client & 255}` },
          },
          env
        );
        // The release channel's own refusal, not another 403 on the way (a module's feature
        // flag or a handler error), so every left-out module answers alike (HOO-2620).
        const parsed = refusalBodySchema.safeParse(await response.json());
        const error = parsed.success ? parsed.data.error : undefined;
        // A private preview module is decided by authentication (earn.private-preview.test.ts),
        // so an anonymous caller is refused there, before any handler, with a 401.
        const owner = ownerOf(path);
        const preview =
          owner !== undefined &&
          owner !== "core" &&
          isModuleInPrivatePreview(releaseChannel, owner);
        const refused =
          (response.status === 403 &&
            error?.code === "FORBIDDEN" &&
            error.message.endsWith("is not available in this release channel.")) ||
          (preview && response.status === 401 && error?.code === "UNAUTHORIZED");
        if (!refused) served.push(`${method} ${path} -> ${response.status} ${error?.message}`);
      }
      expect(served).toEqual([]);
    });
  }
});

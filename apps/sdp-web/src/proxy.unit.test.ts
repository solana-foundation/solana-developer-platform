import { NextFetchEvent } from "next/dist/server/web/spec-extension/fetch-event";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const clerk = vi.hoisted(() => {
  const protect = vi.fn(async () => undefined);
  const auth = Object.assign(
    vi.fn(async () => ({ userId: null as string | null })),
    { protect }
  );
  return { protect, auth };
});

vi.mock("@clerk/nextjs/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@clerk/nextjs/server")>();
  return {
    ...actual,
    clerkMiddleware:
      (
        handler: (auth: typeof clerk.auth, request: NextRequest, event: NextFetchEvent) => unknown
      ) =>
      (request: NextRequest, event: NextFetchEvent) =>
        handler(clerk.auth, request, event),
  };
});

import { PROXIED_PREFIXES, ROOT_ALIASES } from "@/lib/docs-proxy";
import { SENTRY_TUNNEL_PATH } from "@/lib/sentry-tunnel";
import { PRODUCTION_PROJECT, SANDBOX_PROJECT } from "@/test/projects";
import { forwardedRequest } from "@/test/rewrite";
import { config, isPublicRoute, proxy, rejectCrossSiteWrite } from "./proxy";

describe("public web routes", () => {
  it("keeps the workspace loading transition available during bootstrap", () => {
    expect(isPublicRoute(new NextRequest("https://dashboard.example.com/workspace-loading"))).toBe(
      true
    );
    expect(
      isPublicRoute(new NextRequest("https://dashboard.example.com/api/workspace-status"))
    ).toBe(true);
  });

  it("serves the Terms of Use to anyone, signed in or not", () => {
    expect(isPublicRoute(new NextRequest("https://dashboard.example.com/terms"))).toBe(true);
  });

  it("serves the Earn page to anyone, and nothing under it", () => {
    expect(isPublicRoute(new NextRequest("https://dashboard.example.com/earn"))).toBe(true);
    expect(isPublicRoute(new NextRequest("https://dashboard.example.com/earn/anything"))).toBe(
      false
    );
  });

  it("keeps shareable payment checkout links unauthenticated", () => {
    expect(isPublicRoute(new NextRequest("https://dashboard.example.com/pay/public-token"))).toBe(
      true
    );
    expect(isPublicRoute(new NextRequest("https://dashboard.example.com/pay"))).toBe(false);
    expect(
      isPublicRoute(new NextRequest("https://dashboard.example.com/pay/public-token/internal"))
    ).toBe(false);
    expect(isPublicRoute(new NextRequest("https://dashboard.example.com/pay/admin/settings"))).toBe(
      false
    );
    expect(isPublicRoute(new NextRequest("https://dashboard.example.com/dashboard/payments"))).toBe(
      false
    );
  });
});

describe("rejectCrossSiteWrite", () => {
  function write(path: string, headers: Record<string, string> = {}, method = "POST") {
    return new NextRequest(`https://dashboard.example.com${path}`, { method, headers });
  }

  it("refuses a cross-origin write to a BFF money route", async () => {
    const response = rejectCrossSiteWrite(
      write("/api/dashboard/markets/earn/withdraw", {
        origin: "https://attacker.example",
      })
    );

    expect(response?.status).toBe(403);
    expect(await response?.json()).toEqual({
      error: { message: "Cross-origin request refused" },
    });
  });

  it("refuses a write from the sandboxed null origin", () => {
    const response = rejectCrossSiteWrite(
      write("/api/dashboard/payments/transfers", { origin: "null" })
    );
    expect(response?.status).toBe(403);
  });

  it("allows a same-origin write", () => {
    expect(
      rejectCrossSiteWrite(
        write("/api/dashboard/markets/earn/withdraw", {
          origin: "https://dashboard.example.com",
        })
      )
    ).toBeNull();
  });

  it("allows an origin-less write unless Sec-Fetch-Site marks it cross-site", () => {
    expect(rejectCrossSiteWrite(write("/api/dashboard/payments/transfers"))).toBeNull();
    expect(
      rejectCrossSiteWrite(
        write("/api/dashboard/payments/transfers", { "sec-fetch-site": "same-origin" })
      )
    ).toBeNull();
    expect(
      rejectCrossSiteWrite(
        write("/api/dashboard/payments/transfers", { "sec-fetch-site": "cross-site" })
      )?.status
    ).toBe(403);
  });

  it("leaves reads to the same-origin policy", () => {
    expect(
      rejectCrossSiteWrite(
        write("/api/dashboard/operations", { origin: "https://attacker.example" }, "GET")
      )
    ).toBeNull();
  });

  it("gates playground writes but not routes outside the BFF", () => {
    expect(
      rejectCrossSiteWrite(
        write("/api/playground/v1/payments/transfers/execute", {
          origin: "https://attacker.example",
        })
      )?.status
    ).toBe(403);
    expect(
      rejectCrossSiteWrite(write("/api/workspace-status", { origin: "https://attacker.example" }))
    ).toBeNull();
  });

  it("refuses a cross-origin Server Action posted to a page and allows a same-origin one", () => {
    const settingsPath = `/dashboard/${PRODUCTION_PROJECT.id}/settings`;
    expect(
      rejectCrossSiteWrite(
        write(settingsPath, { "next-action": "action_test", origin: "https://attacker.example" })
      )?.status
    ).toBe(403);
    expect(
      rejectCrossSiteWrite(
        write(settingsPath, {
          "next-action": "action_test",
          origin: "https://dashboard.example.com",
        })
      )
    ).toBeNull();
  });

  it("refuses a Server Action with neither Origin nor Sec-Fetch-Site only while it carries the Clerk session cookie", () => {
    const settingsPath = `/dashboard/${PRODUCTION_PROJECT.id}/settings`;
    expect(
      rejectCrossSiteWrite(
        write(settingsPath, { "next-action": "action_test", cookie: "__session=session_synthetic" })
      )?.status
    ).toBe(403);
    expect(
      rejectCrossSiteWrite(
        write(settingsPath, { "next-action": "action_test", cookie: "__session_abc123=synthetic" })
      )?.status
    ).toBe(403);
    expect(rejectCrossSiteWrite(write(settingsPath, { "next-action": "action_test" }))).toBeNull();
  });
});

describe("proxy request project", () => {
  async function runProxy(request: NextRequest): Promise<Response> {
    const result = await proxy(
      request,
      new NextFetchEvent({ request, page: "/", context: undefined })
    );
    if (!(result instanceof Response)) {
      throw new Error(`proxy returned no response for ${request.nextUrl.pathname}`);
    }
    return result;
  }

  function dashboardRequest(
    path: string,
    init: { method: string; headers: Record<string, string> }
  ) {
    return new NextRequest(`https://dashboard.example.com${path}`, init);
  }

  function forwardedProjectId(response: Response): string | null {
    return response.headers.get("x-middleware-request-x-project-id");
  }

  function overriddenRequestHeaderNames(response: Response): string[] {
    const names = response.headers.get("x-middleware-override-headers");
    if (names === null) {
      throw new Error("proxy forwarded no request headers");
    }
    return names.split(",");
  }

  function lastUsedCookies(response: Response): string[] {
    return response.headers
      .getSetCookie()
      .filter((cookie) => cookie.startsWith("sdp_selected_project_id="));
  }

  it("scopes a page render to the project in its URL over a browser-sent one", async () => {
    const response = await runProxy(
      dashboardRequest(`/dashboard/${SANDBOX_PROJECT.id}/api-keys`, {
        method: "GET",
        headers: { "x-project-id": PRODUCTION_PROJECT.id },
      })
    );

    expect(response.headers.get("location")).toBeNull();
    expect(forwardedProjectId(response)).toBe(SANDBOX_PROJECT.id);
  });

  it("scopes a server action to the project of the tab that posted it", async () => {
    const response = await runProxy(
      dashboardRequest(`/dashboard/${PRODUCTION_PROJECT.id}`, {
        method: "POST",
        headers: { "next-action": "action_test" },
      })
    );

    expect(forwardedProjectId(response)).toBe(PRODUCTION_PROJECT.id);
  });

  it("drops a browser-sent project on a page outside any project", async () => {
    for (const path of ["/dashboard", "/dashboard/payments", "/dashboard//evil.com", "/settings"]) {
      const response = await runProxy(
        dashboardRequest(path, { method: "GET", headers: { "x-project-id": SANDBOX_PROJECT.id } })
      );

      expect(response.headers.get("location")).toBeNull();
      expect(forwardedProjectId(response)).toBeNull();
      expect(overriddenRequestHeaderNames(response)).not.toContain("x-project-id");
    }
  });

  it("keeps the project a browser call to the dashboard backend sent", async () => {
    const response = await runProxy(
      dashboardRequest("/api/dashboard/payments/transactions/summary", {
        method: "GET",
        headers: { "x-project-id": SANDBOX_PROJECT.id },
      })
    );

    expect(response.headers.get("location")).toBeNull();
    expect(forwardedProjectId(response)).toBe(SANDBOX_PROJECT.id);
    expect(overriddenRequestHeaderNames(response)).toContain("x-project-id");
  });

  it("records a project-scoped page as the last-used project", async () => {
    const response = await runProxy(
      dashboardRequest(`/dashboard/${SANDBOX_PROJECT.id}/api-keys`, {
        method: "GET",
        headers: { cookie: `sdp_selected_project_id=${PRODUCTION_PROJECT.id}` },
      })
    );

    expect(lastUsedCookies(response)).toHaveLength(1);
    expect(lastUsedCookies(response)[0]).toMatch(
      new RegExp(`^sdp_selected_project_id=${SANDBOX_PROJECT.id};`)
    );
  });

  it("records nothing outside a project-scoped page", async () => {
    for (const path of ["/dashboard", "/api/dashboard/payments/transactions/summary"]) {
      const response = await runProxy(
        dashboardRequest(path, { method: "GET", headers: { "x-project-id": SANDBOX_PROJECT.id } })
      );

      expect(lastUsedCookies(response)).toEqual([]);
    }
  });
});

describe("signed-out workspace hints", () => {
  it("sends a signed-out page to sign-in with its path and query to come back to", async () => {
    const request = new NextRequest(
      `https://dashboard.example.com/dashboard/${SANDBOX_PROJECT.id}/payments?tab=x`
    );
    await proxy(request, new NextFetchEvent({ page: "/", request, context: undefined }));

    expect(clerk.protect).toHaveBeenLastCalledWith({
      unauthenticatedUrl: `https://dashboard.example.com/sign-in?redirect_url=%2Fdashboard%2F${SANDBOX_PROJECT.id}%2Fpayments%3Ftab%3Dx`,
    });
  });

  it("expires the last-selected project on the sign-in page", async () => {
    const request = new NextRequest("https://dashboard.example.com/sign-in", {
      headers: { cookie: `sdp_selected_project_id=${PRODUCTION_PROJECT.id}` },
    });
    const response = await proxy(
      request,
      new NextFetchEvent({ page: "/sign-in", request, context: undefined })
    );
    expect(response?.headers.get("set-cookie")).toContain("sdp_selected_project_id=;");
    expect(response?.headers.get("set-cookie")).toContain("Max-Age=0");
  });
});

describe("requests served by another origin", () => {
  const SESSION_HEADERS = {
    cookie: "__session=synthetic.session.jwt; __client_uat=1",
    authorization: "Bearer synthetic",
  };

  beforeEach(() => {
    vi.stubEnv("SDP_DOCS_PROXY_ORIGIN", "");
    vi.stubEnv("NEXT_PUBLIC_DISABLE_SENTRY", "");
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "https://publickey@o1.ingest.sentry.io/2");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function runProxy(request: NextRequest) {
    clerk.protect.mockClear();
    return proxy(request, new NextFetchEvent({ request, page: "/", context: undefined }));
  }

  it("sends a docs page to the docs app without the session, and never through Clerk", async () => {
    const response = await runProxy(
      new NextRequest("https://dashboard.example.com/docs/getting-started?x=1", {
        headers: { ...SESSION_HEADERS, accept: "text/html" },
      })
    );

    const forwarded = forwardedRequest(response);
    expect(forwarded.url).toBe("https://docs.platform.solana.com/docs/getting-started?x=1");
    expect(forwarded.headers).toEqual({ accept: "text/html" });
    expect(clerk.protect).not.toHaveBeenCalled();
  });

  it("drops the session from the Sentry tunnel even when the browser sends one", async () => {
    const response = await runProxy(
      new NextRequest(`https://dashboard.example.com${SENTRY_TUNNEL_PATH}`, {
        method: "POST",
        headers: { ...SESSION_HEADERS, "content-length": "10" },
      })
    );

    const forwarded = forwardedRequest(response);
    expect(new URL(forwarded.url).origin).toBe("https://o1.ingest.sentry.io");
    expect(Object.keys(forwarded.headers).sort()).toEqual(["content-length", "content-type"]);
    expect(clerk.protect).not.toHaveBeenCalled();
  });

  it("refuses a page load on the Sentry tunnel", async () => {
    const response = await runProxy(
      new NextRequest(`https://dashboard.example.com${SENTRY_TUNNEL_PATH}?o=1&p=2`, {
        headers: SESSION_HEADERS,
      })
    );

    expect(response?.status).toBe(405);
    expect(response?.headers.get("x-middleware-rewrite")).toBeNull();
  });
});

describe("proxy matcher", () => {
  // A path the matcher skips never reaches the proxy, so Next would serve its
  // own 404 instead of the docs app or the tunnel.
  const offOriginPaths = [
    SENTRY_TUNNEL_PATH,
    ...Object.keys(ROOT_ALIASES),
    ...PROXIED_PREFIXES.flatMap((prefix) => [
      prefix,
      `${prefix}/getting-started`,
      `${prefix}/nested/page.md`,
      `${prefix}/assets/logo.png`,
    ]),
  ];

  it.each(offOriginPaths)("runs the proxy on %s", (pathname) => {
    expect(
      unstable_doesMiddlewareMatch({ config, url: `https://dashboard.example.com${pathname}` })
    ).toBe(true);
  });
});

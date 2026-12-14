import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forwardedRequest } from "@/test/rewrite";
import { docsProxyPath, routeDocsProxy } from "./docs-proxy";

const ORIGIN = "https://docs.example.com";

describe("docsProxyPath", () => {
  it("maps the docs paths and the root aliases agents look for", () => {
    expect(docsProxyPath("/docs")).toBe("/docs");
    expect(docsProxyPath("/docs/guides/payments")).toBe("/docs/guides/payments");
    expect(docsProxyPath("/docs/_next/static/chunks/app.js")).toBe(
      "/docs/_next/static/chunks/app.js"
    );
    expect(docsProxyPath("/provider-onboarding/form")).toBe("/provider-onboarding/form");
    expect(docsProxyPath("/llms.txt")).toBe("/docs/ai/llms.txt");
    expect(docsProxyPath("/llms-full.txt")).toBe("/docs/ai/llms-full.txt");
    expect(docsProxyPath("/postman/collection.json")).toBe("/docs/postman/collection.json");
    expect(docsProxyPath("/SKILL.md")).toBe("/SKILL.md");
    expect(docsProxyPath("/docs.md")).toBe("/docs.md");
  });

  it("leaves the dashboard's own paths alone", () => {
    for (const path of [
      "/",
      "/dashboard",
      "/docsx",
      "/documents",
      "/postman/other.json",
      "/sign-in",
    ]) {
      expect(docsProxyPath(path)).toBeNull();
    }
  });
});

describe("routeDocsProxy", () => {
  beforeEach(() => {
    vi.stubEnv("SDP_DOCS_PROXY_ORIGIN", ORIGIN);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("forwards a docs request with its query and without the session", () => {
    const forwarded = forwardedRequest(
      routeDocsProxy(
        new NextRequest("https://dashboard.example.com/docs/guides?_rsc=abc", {
          headers: {
            accept: "text/x-component",
            rsc: "1",
            "next-router-state-tree": "tree",
            cookie: "__session=synthetic.session.jwt; sdp-time-zone=UTC",
            authorization: "Bearer synthetic",
            "x-forwarded-for": "203.0.113.9",
          },
        })
      )
    );

    expect(forwarded.url).toBe(`${ORIGIN}/docs/guides?_rsc=abc`);
    expect(forwarded.headers).toEqual({
      accept: "text/x-component",
      rsc: "1",
      "next-router-state-tree": "tree",
    });
  });

  it("sends no inbound header when the request carries none of the forwarded ones", () => {
    const forwarded = forwardedRequest(
      routeDocsProxy(
        new NextRequest("https://dashboard.example.com/docs", {
          headers: { cookie: "__session=synthetic.session.jwt", authorization: "Bearer synthetic" },
        })
      )
    );

    expect(forwarded.headers).toEqual({ accept: "*/*" });
  });

  it("does not route a dashboard path", () => {
    expect(routeDocsProxy(new NextRequest("https://dashboard.example.com/dashboard"))).toBeNull();
  });
});

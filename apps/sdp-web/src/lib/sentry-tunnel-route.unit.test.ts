import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forwardedRequest } from "@/test/rewrite";
import { SENTRY_TUNNEL_MAX_BYTES, SENTRY_TUNNEL_PATH, sentryBrowserTunnel } from "./sentry-tunnel";
import {
  routeSentryTunnel,
  sentryEnvelopeUrl,
  sentryTunnelDestination,
} from "./sentry-tunnel-route";

const DSN = "https://publickey@o11.ingest.us.sentry.io/22";

function tunnelRequest(
  init: { method?: string; headers?: Record<string, string> } = {},
  path = SENTRY_TUNNEL_PATH
) {
  return new NextRequest(`https://dashboard.example.com${path}`, {
    method: init.method ?? "POST",
    headers: init.headers ?? { "content-length": "100" },
  });
}

describe("sentryBrowserTunnel", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("sends directly to Sentry on Vercel previews", () => {
    vi.stubEnv("NEXT_PUBLIC_VERCEL_ENV", "preview");
    expect(sentryBrowserTunnel()).toBeUndefined();
  });

  it("keeps the same-origin tunnel in production", () => {
    vi.stubEnv("NEXT_PUBLIC_VERCEL_ENV", "production");
    expect(sentryBrowserTunnel()).toBe(SENTRY_TUNNEL_PATH);
  });
});

describe("sentryEnvelopeUrl", () => {
  it("builds the envelope endpoint for a SaaS DSN", () => {
    expect(sentryEnvelopeUrl(DSN)?.toString()).toBe(
      "https://o11.ingest.us.sentry.io/api/22/envelope/?sentry_version=7&sentry_key=publickey"
    );
  });

  it("keeps a self-hosted path prefix and port", () => {
    expect(sentryEnvelopeUrl("https://k@sentry.example.com:9000/base/3")?.toString()).toBe(
      "https://sentry.example.com:9000/base/api/3/envelope/?sentry_version=7&sentry_key=k"
    );
  });

  it("sends only the public key from a DSN that carries a secret", () => {
    expect(sentryEnvelopeUrl("https://k:secret@o1.ingest.sentry.io/2")?.toString()).toBe(
      "https://o1.ingest.sentry.io/api/2/envelope/?sentry_version=7&sentry_key=k"
    );
  });

  it("rejects a malformed DSN", () => {
    for (const dsn of [
      "",
      "not a url",
      "https://o1.ingest.sentry.io/2",
      "https://k@host/abc",
      "ftp://k@host/2",
    ]) {
      expect(sentryEnvelopeUrl(dsn)).toBeNull();
    }
  });
});

describe("sentryTunnelDestination", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_DISABLE_SENTRY", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is the configured project's envelope endpoint", () => {
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", ` ${DSN} `);
    expect(sentryTunnelDestination()?.toString()).toBe(sentryEnvelopeUrl(DSN)?.toString());
  });

  it("is null where Sentry is off", () => {
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "");
    expect(sentryTunnelDestination()).toBeNull();
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", DSN);
    vi.stubEnv("NEXT_PUBLIC_DISABLE_SENTRY", "1");
    expect(sentryTunnelDestination()).toBeNull();
  });

  it("throws for a DSN that is set but malformed", () => {
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "https://o1.ingest.sentry.io/2");
    expect(() => sentryTunnelDestination()).toThrow("NEXT_PUBLIC_SENTRY_DSN is not a Sentry DSN");
  });
});

describe("routeSentryTunnel", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_DISABLE_SENTRY", "");
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", DSN);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("leaves other paths alone", () => {
    expect(routeSentryTunnel(tunnelRequest({}, "/monitoringx"))).toBeNull();
    expect(routeSentryTunnel(tunnelRequest({}, "/dashboard"))).toBeNull();
  });

  it("forwards the envelope to the configured project with no inbound header", () => {
    const forwarded = forwardedRequest(
      routeSentryTunnel(
        tunnelRequest({
          headers: {
            "content-length": "100",
            cookie: "__session=synthetic.session.jwt",
            authorization: "Bearer synthetic",
            origin: "https://dashboard.example.com",
            referer: "https://dashboard.example.com/dashboard/p/payments",
            "user-agent": "test-agent",
            "x-forwarded-for": "203.0.113.9",
          },
        })
      )
    );

    expect(forwarded.url).toBe(sentryEnvelopeUrl(DSN)?.toString());
    expect(forwarded.headers).toEqual({
      "content-length": "100",
      "content-type": "application/x-sentry-envelope",
    });
  });

  it("ignores where the request says to send the envelope", () => {
    const forwarded = forwardedRequest(
      routeSentryTunnel(
        new NextRequest(`https://dashboard.example.com${SENTRY_TUNNEL_PATH}?o=999&p=999&r=de`, {
          method: "POST",
          headers: { "content-length": "100" },
        })
      )
    );

    expect(forwarded.url).toBe(sentryEnvelopeUrl(DSN)?.toString());
  });

  it("refuses anything but a POST", () => {
    for (const method of ["GET", "HEAD", "PUT", "OPTIONS"]) {
      const response = routeSentryTunnel(tunnelRequest({ method, headers: {} }));
      expect(response?.status).toBe(405);
      expect(response?.headers.get("x-middleware-rewrite")).toBeNull();
    }
  });

  it("refuses a body without a declared length, an empty one, or one over the limit", () => {
    expect(routeSentryTunnel(tunnelRequest({ headers: {} }))?.status).toBe(411);
    expect(routeSentryTunnel(tunnelRequest({ headers: { "content-length": "abc" } }))?.status).toBe(
      411
    );
    expect(routeSentryTunnel(tunnelRequest({ headers: { "content-length": "0" } }))?.status).toBe(
      400
    );
    expect(
      routeSentryTunnel(
        tunnelRequest({ headers: { "content-length": String(SENTRY_TUNNEL_MAX_BYTES + 1) } })
      )?.status
    ).toBe(413);
    expect(
      routeSentryTunnel(
        tunnelRequest({ headers: { "content-length": String(SENTRY_TUNNEL_MAX_BYTES) } })
      )?.headers.get("x-middleware-rewrite")
    ).not.toBeNull();
  });

  it("answers 404 where Sentry is off", () => {
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "");
    expect(routeSentryTunnel(tunnelRequest())?.status).toBe(404);
  });
});

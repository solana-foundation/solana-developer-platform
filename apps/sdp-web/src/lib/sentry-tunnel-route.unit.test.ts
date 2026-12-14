import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { forwardedRequest } from "@/test/rewrite";
import { SENTRY_TUNNEL_PATH } from "./sentry-tunnel";
import {
  routeSentryTunnel,
  SENTRY_TUNNEL_MAX_BYTES,
  sentryEnvelopeUrl,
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

describe("routeSentryTunnel", () => {
  it("leaves other paths alone", () => {
    expect(routeSentryTunnel(tunnelRequest({}, "/monitoringx"), DSN)).toBeNull();
    expect(routeSentryTunnel(tunnelRequest({}, "/dashboard"), DSN)).toBeNull();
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
        }),
        DSN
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
        }),
        DSN
      )
    );

    expect(forwarded.url).toBe(sentryEnvelopeUrl(DSN)?.toString());
  });

  it("refuses anything but a POST", () => {
    for (const method of ["GET", "HEAD", "PUT", "OPTIONS"]) {
      const response = routeSentryTunnel(tunnelRequest({ method, headers: {} }), DSN);
      expect(response?.status).toBe(405);
      expect(response?.headers.get("x-middleware-rewrite")).toBeNull();
    }
  });

  it("refuses a body without a declared length, an empty one, or one over the limit", () => {
    expect(routeSentryTunnel(tunnelRequest({ headers: {} }), DSN)?.status).toBe(411);
    expect(
      routeSentryTunnel(tunnelRequest({ headers: { "content-length": "abc" } }), DSN)?.status
    ).toBe(411);
    expect(
      routeSentryTunnel(tunnelRequest({ headers: { "content-length": "0" } }), DSN)?.status
    ).toBe(400);
    expect(
      routeSentryTunnel(
        tunnelRequest({ headers: { "content-length": String(SENTRY_TUNNEL_MAX_BYTES + 1) } }),
        DSN
      )?.status
    ).toBe(413);
    expect(
      routeSentryTunnel(
        tunnelRequest({ headers: { "content-length": String(SENTRY_TUNNEL_MAX_BYTES) } }),
        DSN
      )?.headers.get("x-middleware-rewrite")
    ).not.toBeNull();
  });

  it("answers 404 where Sentry is off or misconfigured", () => {
    expect(routeSentryTunnel(tunnelRequest(), undefined)?.status).toBe(404);
    expect(routeSentryTunnel(tunnelRequest(), "https://o1.ingest.sentry.io/2")?.status).toBe(404);
  });
});

import { getEnvelopeEndpointWithUrlEncodedAuth, makeDsn } from "@sentry/core";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { z } from "zod";
import { rewriteOffOrigin } from "@/lib/off-origin";
import { SENTRY_TUNNEL_MAX_BYTES, SENTRY_TUNNEL_PATH } from "@/lib/sentry-tunnel";

/** Content-Length is forwarded so the envelope is not re-chunked on the way. */
const FORWARDED_HEADERS = ["content-length"] as const;

/** A configured DSN, as the envelope endpoint it names. */
const SENTRY_DSN_SCHEMA = z.string().transform((dsn, ctx) => {
  const endpoint = sentryEnvelopeUrl(dsn);
  if (endpoint === null) {
    ctx.addIssue({ code: "custom", message: "NEXT_PUBLIC_SENTRY_DSN is not a Sentry DSN" });
    return z.NEVER;
  }
  return endpoint;
});

/**
 * The envelope endpoint this deployment reports to, or null where Sentry is
 * off. Matches the gate in `instrumentation-client.ts`. A DSN that is set but
 * malformed throws, so the tunnel fails loudly instead of answering 404.
 */
export function sentryTunnelDestination(): URL | null {
  if (process.env.NODE_ENV === "development" || process.env.NEXT_PUBLIC_DISABLE_SENTRY === "1") {
    return null;
  }
  const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN?.trim();
  if (!dsn) {
    return null;
  }
  return SENTRY_DSN_SCHEMA.parse(dsn);
}

/**
 * The envelope endpoint for a DSN, authenticated by the DSN's public key in the
 * query, built by the same helpers the Sentry SDK uses. Null when the DSN is
 * malformed; the checks are repeated here because the SDK's own validation is
 * dropped from production bundles.
 */
export function sentryEnvelopeUrl(dsn: string): URL | null {
  const components = makeDsn(dsn);
  if (
    components === undefined ||
    (components.protocol !== "https" && components.protocol !== "http") ||
    !components.publicKey ||
    !/^\d+$/.test(components.projectId)
  ) {
    return null;
  }
  return new URL(getEnvelopeEndpointWithUrlEncodedAuth(components));
}

/**
 * Routes a request on the tunnel path: a POST with a declared, bounded body goes
 * to the configured project's envelope endpoint, carrying the body and nothing
 * the browser sent with it. Any other request on the path is refused here.
 * Null for any other path.
 */
export function routeSentryTunnel(req: NextRequest): NextResponse | null {
  const { pathname } = req.nextUrl;
  if (pathname !== SENTRY_TUNNEL_PATH && pathname !== `${SENTRY_TUNNEL_PATH}/`) {
    return null;
  }
  const destination = sentryTunnelDestination();
  if (destination === null) {
    return new NextResponse(null, { status: 404 });
  }
  if (req.method !== "POST") {
    return new NextResponse(null, { status: 405, headers: { Allow: "POST" } });
  }
  const declaredLength = req.headers.get("content-length");
  if (declaredLength === null || !/^\d+$/.test(declaredLength)) {
    return new NextResponse(null, { status: 411 });
  }
  const length = Number(declaredLength);
  if (length === 0) {
    return new NextResponse(null, { status: 400 });
  }
  if (length > SENTRY_TUNNEL_MAX_BYTES) {
    return new NextResponse(null, { status: 413 });
  }
  return rewriteOffOrigin(req, destination, FORWARDED_HEADERS, {
    "content-type": "application/x-sentry-envelope",
  });
}

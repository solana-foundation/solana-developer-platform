import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { z } from "zod";
import { FEEDBACK_FILES_MAX_BYTES } from "@/app/(session)/dashboard/[projectId]/feedback/feedback-files";
import { rewriteOffOrigin } from "@/lib/off-origin";
import { SENTRY_TUNNEL_PATH } from "@/lib/sentry-tunnel";

/**
 * The largest envelope the tunnel accepts: a feedback report with its files at
 * their limit, plus room for the event and its replay.
 */
export const SENTRY_TUNNEL_MAX_BYTES = FEEDBACK_FILES_MAX_BYTES + 1024 * 1024;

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
 * query, as the Sentry SDK builds it.
 *
 * @param dsn - A Sentry DSN, `https://<key>@<host>[/<path>]/<projectId>`.
 * @returns The endpoint, or null when the DSN is malformed.
 */
export function sentryEnvelopeUrl(dsn: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(dsn);
  } catch {
    return null;
  }
  const segments = parsed.pathname.split("/").filter(Boolean);
  const projectId = segments.pop();
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    !parsed.username ||
    !projectId ||
    !/^\d+$/.test(projectId)
  ) {
    return null;
  }
  const prefix = segments.map((segment) => `/${segment}`).join("");
  const endpoint = new URL(
    `${parsed.protocol}//${parsed.host}${prefix}/api/${projectId}/envelope/`
  );
  endpoint.searchParams.set("sentry_version", "7");
  endpoint.searchParams.set("sentry_key", parsed.username);
  return endpoint;
}

/**
 * Routes a request on the tunnel path: a POST with a declared, bounded body goes
 * to the configured project's envelope endpoint, carrying the body and nothing
 * the browser sent with it. Any other request on the path is refused here.
 *
 * @param req - The incoming request.
 * @returns The response for a request on the tunnel path, or null for any other path.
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

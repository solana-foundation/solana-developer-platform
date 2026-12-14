import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import {
  FEEDBACK_FILE_MAX_BYTES,
  FEEDBACK_FILES_MAX,
} from "@/app/(session)/dashboard/[projectId]/feedback/feedback-files";
import { rewriteOffOrigin } from "@/lib/off-origin";
import { SENTRY_TUNNEL_PATH } from "@/lib/sentry-tunnel";

/**
 * The largest envelope the tunnel accepts: a feedback report with every file at
 * its limit, plus room for the event and its replay.
 */
export const SENTRY_TUNNEL_MAX_BYTES = FEEDBACK_FILES_MAX * FEEDBACK_FILE_MAX_BYTES + 1024 * 1024;

/** Content-Length is forwarded so the envelope is not re-chunked on the way. */
const FORWARDED_HEADERS = ["content-length"] as const;

/**
 * The DSN this deployment reports to, or undefined where Sentry is off. Matches
 * the gate in `instrumentation-client.ts`.
 */
export function configuredSentryDsn(): string | undefined {
  if (process.env.NODE_ENV === "development" || process.env.NEXT_PUBLIC_DISABLE_SENTRY === "1") {
    return undefined;
  }
  return process.env.NEXT_PUBLIC_SENTRY_DSN?.trim() || undefined;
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
 * @param dsn - The configured DSN, or undefined where Sentry is off.
 * @returns The response for a request on the tunnel path, or null for any other path.
 */
export function routeSentryTunnel(req: NextRequest, dsn: string | undefined): NextResponse | null {
  const { pathname } = req.nextUrl;
  if (pathname !== SENTRY_TUNNEL_PATH && pathname !== `${SENTRY_TUNNEL_PATH}/`) {
    return null;
  }
  const destination = dsn ? sentryEnvelopeUrl(dsn) : null;
  if (!destination) {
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

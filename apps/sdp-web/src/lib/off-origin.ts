import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

/**
 * Request headers that carry the caller's identity. None of them ever leaves the
 * dashboard for another origin.
 */
const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "x-api-key",
]);

function isCredentialHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return CREDENTIAL_HEADERS.has(lower) || lower.startsWith("x-clerk-");
}

/**
 * Sends a request on to another origin with a request built from scratch.
 *
 * A `rewrites()` entry in next.config forwards every request header to its
 * destination, the Clerk session cookie included. Every request the dashboard
 * passes to another origin goes through here instead, and carries only the
 * headers named in `forward` and `set` (or an Accept for any type when neither yields one).
 *
 * @param req - The incoming request.
 * @param destination - Where the request goes; another origin than the dashboard's.
 * @param forward - Lowercase names of request headers to pass through unchanged.
 * @param set - Headers to send with fixed values.
 * @returns The rewrite response for the proxy to return.
 * @throws When the destination is the dashboard itself or a credential header is named.
 */
export function rewriteOffOrigin(
  req: NextRequest,
  destination: URL,
  forward: readonly string[],
  set: Readonly<Record<string, string>> = {}
): NextResponse {
  if (destination.origin === req.nextUrl.origin) {
    throw new Error("rewriteOffOrigin is for other origins; rewrite same-origin paths directly");
  }
  const headers = new Headers();
  for (const name of forward) {
    if (isCredentialHeader(name)) {
      throw new Error(`rewriteOffOrigin never forwards ${name}`);
    }
    const value = req.headers.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  for (const [name, value] of Object.entries(set)) {
    if (isCredentialHeader(name)) {
      throw new Error(`rewriteOffOrigin never sends ${name}`);
    }
    headers.set(name, value);
  }
  // Next replaces the forwarded request's headers with exactly this set, but
  // only when it names at least one header: an empty set forwards every inbound
  // header unchanged. No Accept header means any type, so sending one keeps the
  // set non-empty without changing what the request asks for.
  if ([...headers.keys()].length === 0) {
    headers.set("accept", "*/*");
  }
  return NextResponse.rewrite(destination, { request: { headers } });
}

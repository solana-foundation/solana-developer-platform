import type { NextRequest, NextResponse } from "next/server";
import { rewriteOffOrigin } from "@/lib/off-origin";

/**
 * What a docs page, asset or Next client navigation needs from the request.
 * Content negotiation picks HTML or Markdown; the `rsc` and `next-*` headers
 * make client navigation inside the docs app return its flight payload.
 */
const FORWARDED_HEADERS = [
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "if-modified-since",
  "if-none-match",
  "range",
  "user-agent",
  "rsc",
  "next-router-prefetch",
  "next-router-segment-prefetch",
  "next-router-state-tree",
  "next-url",
] as const;

/** Root paths agents and tools look for, served from the docs app's canonical copies. */
const ROOT_ALIASES = {
  "/postman/collection.json": "/docs/postman/collection.json",
  // Agents look for llms.txt at the site root; the docs app keeps them under /docs/ai.
  "/llms.txt": "/docs/ai/llms.txt",
  "/llms-full.txt": "/docs/ai/llms-full.txt",
  // The docs skill agents install; the docs app serves it from public/.
  "/SKILL.md": "/SKILL.md",
  "/docs.md": "/docs.md",
} as const satisfies Record<string, string>;

function isRootAlias(pathname: string): pathname is keyof typeof ROOT_ALIASES {
  return Object.hasOwn(ROOT_ALIASES, pathname);
}

/** Path prefixes the docs app serves under the dashboard's origin. */
const PROXIED_PREFIXES = ["/docs", "/provider-onboarding"] as const;

/**
 * The docs app origin. Production points at the docs project, not the public
 * `/docs` URL, which would route back to this app.
 */
export function docsProxyOrigin(): string {
  return (
    process.env.SDP_DOCS_PROXY_ORIGIN?.trim() ||
    (process.env.NODE_ENV === "development"
      ? "http://localhost:3001"
      : "https://docs.platform.solana.com")
  ).replace(/\/$/, "");
}

/**
 * The docs app path a dashboard path maps to.
 *
 * @param pathname - The dashboard request path.
 * @returns The docs app path, or null when the docs app does not serve it.
 */
export function docsProxyPath(pathname: string): string | null {
  if (isRootAlias(pathname)) {
    return ROOT_ALIASES[pathname];
  }
  const proxied = PROXIED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
  return proxied ? pathname : null;
}

/**
 * Sends a docs request to the docs app without the dashboard's cookies or any
 * other credential.
 *
 * @param req - The incoming request.
 * @returns The rewrite, or null when the path is not a docs path.
 */
export function routeDocsProxy(req: NextRequest): NextResponse | null {
  const path = docsProxyPath(req.nextUrl.pathname);
  if (path === null) {
    return null;
  }
  const destination = new URL(`${docsProxyOrigin()}${path}`);
  destination.search = req.nextUrl.search;
  return rewriteOffOrigin(req, destination, FORWARDED_HEADERS);
}

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { NextConfig } from "next";
import { describe, expect, it } from "vitest";
import nextConfig from "@/next.config";

type Rewrite = { source: string; destination: string };

async function rewritesOf(config: NextConfig): Promise<Rewrite[]> {
  const result = await config.rewrites?.();
  if (result === undefined) {
    return [];
  }
  if (Array.isArray(result)) {
    return result;
  }
  return [...(result.beforeFiles ?? []), ...(result.afterFiles ?? []), ...(result.fallback ?? [])];
}

function isOtherOrigin(destination: string): boolean {
  return !destination.startsWith("/") || destination.startsWith("//");
}

describe("requests to other origins", () => {
  // Next forwards every request header with a config rewrite, the Clerk
  // session cookie included. Requests to another origin go through
  // rewriteOffOrigin in proxy.ts, which forwards only named headers.
  it("are never config rewrites", async () => {
    const offOrigin = (await rewritesOf(nextConfig)).filter((rewrite) =>
      isOtherOrigin(rewrite.destination)
    );

    expect(offOrigin).toEqual([]);
  });

  // The Sentry tunnel's size limit is Next's default proxy body buffer; a
  // smaller buffer would cut envelopes off on the way to Sentry.
  it("leave the proxy's body buffer at the size the Sentry tunnel expects", () => {
    expect(nextConfig.experimental?.proxyClientMaxBodySize).toBeUndefined();
  });

  // A rewrite to the dashboard's own origin keeps its headers, and may build its
  // URL from the request (`req.nextUrl`, or `new URL("/path", req.url)` with a
  // literal path). Any other rewrite can leave the origin, so it goes through
  // rewriteOffOrigin.
  it("are rewritten only by rewriteOffOrigin", () => {
    const srcDir = path.resolve(__dirname);
    const helper = path.join(srcDir, "lib", "off-origin.ts");
    const sameOrigin =
      /^NextResponse\.rewrite\(\s*(req\.nextUrl(\.clone\(\))?\s*[,)]|new URL\(\s*(["'`])\/(?!\/)[^"'`$]*\3,\s*req\.(url|nextUrl)\s*\))/;
    const scanned = readdirSync(srcDir, { recursive: true, encoding: "utf8" }).filter(
      (file) => /\.(ts|tsx)$/.test(file) && !/\.test\.tsx?$/.test(file)
    );
    // An empty scan cannot tell "covered" from "scanned nothing".
    expect(scanned.length).toBeGreaterThan(500);
    const offenders = scanned
      .map((file) => path.join(srcDir, file))
      .filter((file) => file !== helper)
      .filter((file) => {
        const source = readFileSync(file, "utf8");
        return [...source.matchAll(/NextResponse\.rewrite\(/g)].some(
          (call) => !sameOrigin.test(source.slice(call.index))
        );
      });

    expect(offenders).toEqual([]);
  });
});

async function headerRules() {
  if (!nextConfig.headers) {
    throw new Error("next.config must define headers()");
  }
  return nextConfig.headers();
}

describe("Response headers", () => {
  it("refuses framing on every route", async () => {
    const rules = await headerRules();
    const everyRoute = rules.find((rule) => rule.source === "/:path*");

    expect(everyRoute?.headers).toEqual(
      expect.arrayContaining([
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
        { key: "X-Frame-Options", value: "DENY" },
      ])
    );
  });

  it("sets no other framing policy that could conflict", async () => {
    const rules = await headerRules();
    const framing = rules.flatMap((rule) =>
      rule.headers
        .filter((header) =>
          ["x-frame-options", "content-security-policy"].includes(header.key.toLowerCase())
        )
        .map((header) => ({ source: rule.source, ...header }))
    );

    expect(framing.map((header) => header.source)).toEqual(["/:path*", "/:path*"]);
  });
});

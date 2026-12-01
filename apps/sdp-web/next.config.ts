import path from "node:path";
import { withSentryConfig } from "@sentry/nextjs/config";
import type { NextConfig } from "next";
import { SENTRY_TUNNEL_PATH } from "./src/lib/sentry-tunnel";

const docsProxyOrigin = (
  process.env.SDP_DOCS_PROXY_ORIGIN?.trim() ||
  (process.env.NODE_ENV === "development"
    ? "http://localhost:3001"
    : "https://docs.platform.solana.com")
).replace(/\/$/, "");

/** How long the router keeps a visited dashboard page, in seconds. */
const KEPT_PAGE_SECONDS = 30;

const nextConfig: NextConfig = {
  distDir: process.env.PLAYWRIGHT_NEXT_DIST_DIR?.trim() || ".next",
  experimental: {
    // Every dashboard page renders per request, and the router keeps such a page for 0 s by
    // default, so each visit, even back to a page left a moment ago, starts from its skeleton.
    // Kept for this long, a page returned to appears at once; only a first visit shows the
    // skeleton. A page whose data the browser reads (`useDashboardRead`) re-reads on mount, so
    // what it shows stays current. A page that renders server data as props shows it as it was
    // when kept, until this runs out or `router.refresh()` or a server action drops the kept
    // pages.
    staleTimes: { dynamic: KEPT_PAGE_SECONDS },
  },
  async rewrites() {
    return [
      {
        source: "/postman/collection.json",
        destination: `${docsProxyOrigin}/docs/postman/collection.json`,
      },
      {
        source: "/provider-onboarding/:path*",
        destination: `${docsProxyOrigin}/provider-onboarding/:path*`,
      },
      // Agents look for llms.txt at the site root; the docs app's canonical copies
      // live under /docs/ai.
      {
        source: "/llms.txt",
        destination: `${docsProxyOrigin}/docs/ai/llms.txt`,
      },
      {
        source: "/llms-full.txt",
        destination: `${docsProxyOrigin}/docs/ai/llms-full.txt`,
      },
      // The docs skill agents install; the docs app serves it from public/.
      {
        source: "/SKILL.md",
        destination: `${docsProxyOrigin}/SKILL.md`,
      },
      {
        source: "/docs.md",
        destination: `${docsProxyOrigin}/docs.md`,
      },
      {
        source: "/docs",
        destination: `${docsProxyOrigin}/docs`,
      },
      {
        source: "/docs/:path*",
        destination: `${docsProxyOrigin}/docs/:path*`,
      },
    ];
  },
  async headers() {
    return [
      {
        // Baseline hardening for every route. nosniff and the referrer
        // default are safe universally; HSTS is ignored over plain HTTP, so
        // self-hosted plain-HTTP deployments are unaffected.
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
        ],
      },
      {
        // Clickjacking protection where the money-movement actions live.
        // Scoped to the dashboard and the BFF: the public /pay/:token request
        // page stays embeddable for issuers.
        source: "/dashboard/:path*",
        headers: [{ key: "X-Frame-Options", value: "SAMEORIGIN" }],
      },
      {
        source: "/api/:path*",
        headers: [{ key: "X-Frame-Options", value: "SAMEORIGIN" }],
      },
      {
        // public/ files are served with max-age=0 by default. The homepage
        // logos are unhashed but rarely change, so a week is a safe TTL.
        source: "/homepage/logos/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=604800" }],
      },
    ];
  },
};

// Standalone output ships a minimal node_modules + server.js for the slim
// Docker runtime (HOO-513). Gated on NEXT_BUILD_STANDALONE so Vercel,
// Playwright, and local `next build` runs don't generate an unused
// .next/standalone tree. The Dockerfile sets the env in the builder stage.
// outputFileTracingRoot walks file tracing up to the monorepo root so
// workspace deps (@sdp/types, patches) are bundled — without it standalone
// misses pnpm-workspace symlinks.
if (process.env.NEXT_BUILD_STANDALONE === "1") {
  nextConfig.output = "standalone";
  nextConfig.outputFileTracingRoot = path.resolve(import.meta.dirname, "../..");
}

const sentryDisabled =
  process.env.NEXT_PUBLIC_DISABLE_SENTRY === "1" || process.env.PLAYWRIGHT_DISABLE_SENTRY === "1";

export default withSentryConfig(nextConfig, {
  // For all available options, see:
  // https://www.npmjs.com/package/@sentry/webpack-plugin#options

  org: "solana-fndn",

  project: "sdp-web",

  // Only print logs for uploading source maps in CI
  silent: !process.env.CI,

  // For all available options, see:
  // https://docs.sentry.io/platforms/javascript/guides/nextjs/manual-setup/

  // Upload a larger set of source maps for prettier stack traces (increases build time)
  widenClientFileUpload: true,

  ...(sentryDisabled
    ? {}
    : {
        // Route browser requests to Sentry through the app's own origin to circumvent ad-blockers.
        // This can increase your server load as well as your hosting bill.
        tunnelRoute: SENTRY_TUNNEL_PATH,
      }),

  // Automatically tree-shake Sentry logger statements to reduce bundle size.
  bundleSizeOptimizations: { excludeDebugStatements: true },
});

import { withSentryConfig } from "@sentry/nextjs/config";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  distDir: process.env.PLAYWRIGHT_NEXT_DIST_DIR?.trim() || ".next",
  // No rewrites to another origin: Next forwards every request header with
  // them, the session cookie included. proxy.ts routes those requests through
  // rewriteOffOrigin (src/lib/off-origin.ts); next-config.unit.test.ts enforces it.
  async headers() {
    return [
      {
        // Baseline hardening for every route. nosniff and the referrer
        // default are safe universally; HSTS is ignored over plain HTTP, so
        // local plain-HTTP runs are unaffected. No page is framed, by this
        // app or any other: frame-ancestors is the standard and
        // X-Frame-Options covers older browsers.
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
          { key: "X-Frame-Options", value: "DENY" },
        ],
      },
      {
        // public/ files are served with max-age=0 by default. The homepage
        // logos are unhashed but rarely change, so a week is a safe TTL.
        source: "/homepage/logos/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=604800" }],
      },
      {
        // The Earn page's logos and coins, for the same reason.
        source: "/earn-landing/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=604800" }],
      },
    ];
  },
};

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

  // No `tunnelRoute`: its rewrite forwards the browser's cookies to Sentry. The
  // browser posts to SENTRY_TUNNEL_PATH (instrumentation-client.ts), which the
  // proxy forwards with the body alone.

  // Automatically tree-shake Sentry logger statements to reduce bundle size.
  bundleSizeOptimizations: { excludeDebugStatements: true },
});

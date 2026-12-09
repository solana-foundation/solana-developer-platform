import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMDX } from "fumadocs-mdx/next";

// Verified with fumadocs-mdx 14.3.1: this internal opt-out keeps Fumadocs from
// rewriting .source after our scripts patch it for Next's parser.
process.env._FUMADOCS_MDX = "1";

const withMDX = createMDX({
  configPath: "source.config.ts",
  outDir: ".source",
});

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  assetPrefix: "/docs",
  async redirects() {
    return [
      {
        source: "/docs/payments/wallet-policies",
        destination: "/docs/developing-with-sdp/manage-api-keys",
        permanent: true,
      },
      {
        source: "/docs/wallet-operations/policies",
        destination: "/docs/developing-with-sdp/manage-api-keys",
        permanent: true,
      },
      {
        source: "/docs/reference/api/policies",
        destination: "/docs/developing-with-sdp/manage-api-keys",
        permanent: true,
      },
      {
        source: "/docs/reference/api/policies/:path*",
        destination: "/docs/developing-with-sdp/manage-api-keys",
        permanent: true,
      },
      {
        source: "/docs/payments/wallet-balances",
        destination: "/docs/wallet-operations/balances",
        permanent: true,
      },
    ];
  },
  async rewrites() {
    return {
      // Ahead of public/: the skill is served with this deployment's URLs, not the committed
      // file's production ones. The route sits under /docs/api, which the middleware skips.
      beforeFiles: [{ source: "/SKILL.md", destination: "/docs/api/skill" }],
      afterFiles: [
        // Raw <img> references to public/images must use /docs/images/... paths:
        // production traffic reaches this app through sdp-web's /docs/:path*
        // proxy, which never forwards root-level /images requests. Map the
        // prefixed paths back onto the public dir.
        {
          source: "/docs/images/:path*",
          destination: "/images/:path*",
        },
        // Serve /docs/:slug.md as the markdown representation of each docs page,
        // and /docs.md as the home's
        {
          source: "/docs.md",
          destination: "/api/docs-md",
        },
        {
          source: "/docs/:slug*.md",
          destination: "/api/docs-md/:slug*",
        },
      ],
    };
  },
  async headers() {
    return [
      {
        // Baseline for every docs route: framing/clickjacking, object and
        // base-tag injection are never legitimate here. Production traffic
        // also reaches this app through sdp-web's server-side /docs proxy,
        // which is never framed either.
        source: "/:path*",
        headers: [
          {
            key: "Content-Security-Policy",
            value: "frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
          },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        ],
      },
    ];
  },
};

// Gated so non-container builds skip the unused standalone tree.
// outputFileTracingRoot is required for pnpm-workspace symlinks to resolve.
if (process.env.NEXT_BUILD_STANDALONE === "1") {
  nextConfig.output = "standalone";
  nextConfig.outputFileTracingRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../.."
  );
}

export default withMDX(nextConfig);

/**
 * The same-origin path the browser posts Sentry envelopes to, so ad blockers
 * that block sentry.io don't drop them. The proxy passes each one to the
 * project's own ingest endpoint with the body and no inbound headers
 * (`sentry-tunnel-route.ts`).
 */
export const SENTRY_TUNNEL_PATH = "/monitoring";

/**
 * Vercel redirects cookie-free tunnel requests to SSO on protected previews.
 * Leave the tunnel unset there so the SDK posts directly to the configured DSN.
 */
export function sentryBrowserTunnel(): string | undefined {
  return process.env.NEXT_PUBLIC_VERCEL_ENV === "preview" ? undefined : SENTRY_TUNNEL_PATH;
}

/**
 * The largest envelope the tunnel accepts: Next's proxy passes on at most 10 MiB
 * of a request body (its default `proxyClientMaxBodySize`) and cuts off the rest.
 */
export const SENTRY_TUNNEL_MAX_BYTES = 10 * 1024 * 1024;

/** Room an envelope keeps for the event and its headers beside the attachments. */
export const SENTRY_ENVELOPE_OVERHEAD_BYTES = 1024 * 1024;

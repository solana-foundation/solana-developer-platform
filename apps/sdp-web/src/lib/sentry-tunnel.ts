/**
 * The same-origin path the browser posts Sentry envelopes to, so ad blockers
 * that block sentry.io don't drop them. The proxy passes each one to the
 * project's own ingest endpoint with the body and no inbound headers
 * (`sentry-tunnel-route.ts`).
 */
export const SENTRY_TUNNEL_PATH = "/monitoring";

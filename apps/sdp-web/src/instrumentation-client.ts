// This file configures the initialization of Sentry on the client.
// The added config here will be used whenever a users loads a page in their browser.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/

import { sentryDataCollection, sentryScrubbingHooks } from "@sdp/redaction/sentry";
import * as Sentry from "@sentry/nextjs";
import { SENTRY_TUNNEL_PATH } from "@/lib/sentry-tunnel";

const sentryDsn =
  process.env.NODE_ENV === "development" || process.env.NEXT_PUBLIC_DISABLE_SENTRY === "1"
    ? undefined
    : process.env.NEXT_PUBLIC_SENTRY_DSN;

if (sentryDsn) {
  Sentry.init({
    dsn: sentryDsn,
    environment: process.env.NEXT_PUBLIC_VERCEL_ENV,

    // Same-origin, so ad blockers that block sentry.io don't drop events. The
    // proxy forwards the body alone; the browser sends no cookies either.
    tunnel: SENTRY_TUNNEL_PATH,
    transportOptions: { fetchOptions: { credentials: "omit" } },

    // Add optional integrations for additional features
    integrations: [
      Sentry.replayIntegration({
        maskAllText: true,
        blockAllMedia: true,
      }),
    ],

    // Define how likely traces are sampled. Adjust this value in production, or use tracesSampler for greater control.
    tracesSampleRate: process.env.NODE_ENV === "production" ? 0.1 : 1,

    // Define how likely Replay events are sampled.
    // This sets the sample rate to be 10%. You may want this to be 100% while
    // in development and sample at a lower rate in production
    replaysSessionSampleRate: 0.1,

    // Define how likely Replay events are sampled when an error occurs.
    replaysOnErrorSampleRate: 1.0,

    // What the SDK may collect on its own: nothing.
    dataCollection: sentryDataCollection,

    // The scrubbing boundary — see the note in sentry.server.config.ts. It runs
    // in the browser too, so a counterparty name that reached a component prop
    // never leaves the tab.
    ...sentryScrubbingHooks,
  });
}

export const onRouterTransitionStart = sentryDsn ? Sentry.captureRouterTransitionStart : undefined;

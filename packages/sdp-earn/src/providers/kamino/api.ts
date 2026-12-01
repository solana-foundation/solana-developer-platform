/**
 * Kamino's public data API. No credential: unlike every other Earn provider
 * this is an open read-only API, which is why there is no `KAMINO_API_KEY` and
 * why `readKaminoConfig`-style credential resolution does not exist here. The
 * "missing API key ⇒ PROVIDER_NOT_CONFIGURED before any network call"
 * invariant (ADR 0002) is vacuous for a provider with no key — nothing about
 * Kamino can be mis-configured into reaching a wrong account.
 *
 * A leaf module on purpose: every Kamino module reads through this base URL
 * and deadline, and a leaf keeps the client and composition reads from
 * importing each other.
 */
export const KAMINO_API_URL = "https://api.kamino.finance";

/**
 * Per-request ceiling for reads against `KAMINO_API_URL`.
 *
 * Both of this API's callers are scheduled jobs that await their steps in
 * sequence, so an unbounded read here is not a slow failure — it spends the
 * whole execution and the steps after it never run.
 *
 * Sized against the tightest of them: the reconciliation job's Cloud Run
 * timeout is 120s (`sdp_api_cron_timeout`), and the metrics refresh runs FIRST,
 * before `runEarnCatalogueSyncIfDue`. Measured, the full pass is ~1.4s for four
 * requests, so 10s is roughly seven times the observed worst case and still
 * leaves the rest of the job its budget. `EARN_PROVIDER_METRICS_DEADLINE_MS`
 * (apps/sdp-api/src/cron/earn-metrics-refresh.ts) is the outer bound on the
 * whole per-provider pass, which is what caps the pagination loop.
 */
export const KAMINO_REQUEST_TIMEOUT_MS = 10_000;

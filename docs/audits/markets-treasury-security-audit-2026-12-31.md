# Security audit: Markets module — Treasury solutions page

**Date:** 2026-12-31 · **Branch:** `security/audit-markets-treasury-1798712109706871411-2798652` · **Base:** `origin/main` (`d947d8670`)

**Scope.** The Markets module's treasury surface — the page historically routed at
`/dashboard/markets/treasury-solutions`, today the Markets overview
(`/dashboard/markets`) and its Treasury/Earn workspace (`markets/earn`,
including strategy records) — audited end to end:

- Browser UI: `apps/sdp-web/src/app/(session)/dashboard/[projectId]/markets/**`,
  the `src/lib/earn-*` clients, stores and hooks they use.
- BFF seam: `apps/sdp-web/src/app/api/dashboard/markets/**` and
  `proxyToSdpApi` (`apps/sdp-web/src/lib/sdp-api.ts`).
- API: `apps/sdp-api/src/routes/earn/**` (authn/authz, scoping, preparation,
  admission), `apps/sdp-api/src/routes/operations/**` (the shared feed the page
  polls), and the money ledger (`core/position-attribution.ts`).
- The DvP half of Markets (`apps/sdp-web/src/app/api/dashboard/markets/dvp/**`
  and its client libs) as the module's other sub-module.

**Threat focus (per the audit brief):** loss of funds and data exfiltration.

## Method

Manual review of every file in the money path (deposit, withdraw, cancel,
review/renewal, idempotency, ledger replay), plus scripted sweeps for injection
and exfiltration sinks across the module, plus verification of the mechanical
invariants the repo enforces (action registry, movement waists, module gates).

## Result

**No medium- or higher-severity findings.** No code changes were required.
Findings below are low-severity or informational hardening notes.

## What was verified sound (loss of funds)

- **Idempotency (replay safety).** Every Earn mutation is sent under a
  persisted, per-request-fingerprint key (`earn-operation-keys.ts`,
  `idempotency-key-store.ts`): claimed in `sessionStorage` before the request,
  scoped to user+org, refused when the browser cannot persist it, retired only
  on a success/replay/422 answer. Wire amounts and Max's share quantity are
  frozen with the key; live quotes and balances cannot change a retained
  request. The API requires the key on every money route and answers replays
  from the movement's own row.
- **Amounts and units.** All money math is exact-decimal string arithmetic
  (`earn-decimal.ts`, `@sdp/payments/decimal`); no float money. Withdrawal
  limits take free shares only (`withdrawableShares`), Max sends `all` or exact
  shares so SDP reads the live balance rather than a stale token estimate, and
  token proration floors rather than rounds up. Unread or unparseable values
  fail closed ("cannot compare" ⇒ do not offer).
- **Slippage.** Deposits and withdrawals send whole basis points parsed from
  digits (never floats), capped by the API at 500 bps and re-validated
  server-side; a required quote floor fails closed when quoting is unavailable.
- **Signing.** Custody signers are derived server-side from the position's
  wallet within the caller's org+project wallet list; callers cannot name a
  signer or fee payer; sponsorship budget is charged to the caller's own
  project. Preparation never signs or broadcasts; execution re-runs live
  admission (jurisdiction, freeze, shelf, quotas) at custody approval and at
  broadcast.
- **Cancellation.** One Cancel path (`canCancel`, `POST /v1/operations/{id}/cancel`),
  one section; no second UI route to cancel or recover.
- **DvP.** Settle/cancel are irreversible state transitions guarded by the
  trade state machine and escrow program, with metered quotas; funding and
  settlement signing stay behind the custody waist.

## What was verified sound (data exfiltration)

- **Tenant isolation.** The BFF authenticates (Clerk session), requires the
  tab's `x-project-id`, forwards no client header bag, and whitelists query
  parameters per route (`core-proxy.ts`); the API re-verifies org/project
  membership on every request, scopes wallets/positions/operations queries by
  organization+project+environment (including the `operationIds` batch poll),
  and answers cross-tenant ids with 404.
- **Renderer sinks.** No `dangerouslySetInnerHTML`/`innerHTML` in the module;
  customer-provided and provider-supplied strings render as text; token marks
  use bundled logos, and issuer-supplied logo URLs must be credential-free
  https (`token-logo-url.ts`).
- **Egress.** The only external navigations are https-validated provider URLs
  (`termsUrl`, onboarding, custody handoff — schema-level `z.url({protocol:/^https$/})`
  or `isHttpsUrl`), `explorer.solana.com` links built from a constant origin
  with encoded parameters (never echoing the keyed RPC URL), and `window.open`
  with `noopener,noreferrer`.
- **Cache/store scoping.** The SWR cache is recreated per session+project;
  idempotency keys are scoped per user+org; the cross-page submissions store is
  guarded by project id. No secrets reach the client (snippets embed only the
  public API base URL).

## Low-severity notes (no fix required; listed for hardening follow-up)

1. `proxyToSdpApi` forwards the browser's `Idempotency-Key` verbatim — no
   format/length check at the BFF (upstream validation is the only guard).
   Defense-in-depth; `Headers` construction blocks CRLF, so no injection.
2. `proxyFailure` returns internal `error.message` text (e.g. env/token
   acquisition failures) to authenticated dashboard users on 500. Minor info
   disclosure; a generic message would be safer.
3. Upstream `trade.id` is interpolated unencoded into in-app hrefs in
   `use-dvp-create-submit.ts` and `dvp-inbound-rows.tsx` (contrast the encoded
   `wallet.id` in the same file). Trade ids are server/on-chain-generated
   addresses, so this is consistency, not exploitability.
4. DvP settle/cancel send no Idempotency-Key; replay safety rests on the trade
   state machine (both are terminal transitions) rather than a persisted key.
   Deliberate per the route comments, but worth revisiting if settle ever
   becomes multi-step.

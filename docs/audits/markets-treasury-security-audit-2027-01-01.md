# Security audit: Markets module — Treasury solutions page

**Date:** 2027-01-01 · **Branch:** `audit/markets-treasury-security-1798798507373318704-1911678` · **Base:** `origin/main` (`d947d8670`)

**Scope.** The Markets module's treasury surface — the page historically routed at
`/dashboard/markets/treasury-solutions`, today the Markets overview
(`/dashboard/markets`) and its Treasury/Earn workspace (`markets/earn`, including
strategy records) — audited end to end for loss of funds and data exfiltration:

- Browser UI: `apps/sdp-web/src/app/(session)/dashboard/[projectId]/markets/**`,
  the `src/lib/earn-*` clients, stores, hooks and derivations they use.
- BFF seam: `apps/sdp-web/src/app/api/dashboard/markets/**`,
  `apps/sdp-web/src/app/api/dashboard/operations/**`, `proxyToSdpApi`
  (`apps/sdp-web/src/lib/sdp-api.ts`) and `dashboardRequest`/`dashboardFetch`
  (`apps/sdp-web/src/lib/dashboard-fetch.ts`).
- API: `apps/sdp-api/src/routes/earn/**` (read/discovery, prepare, admission,
  customer reads), `apps/sdp-api/src/routes/operations/**` (submit, refresh,
  cancel, the shared feed) and the money ledger
  (`earn/core/position-attribution.ts`).
- The DvP half of Markets (`apps/sdp-web/src/app/api/dashboard/markets/dvp/**`
  plus its client hooks, and `apps/sdp-api/src/routes/dvp/**`).

**Threat focus (per the audit brief):** loss of funds and data exfiltration.

## Method

Manual review of every file in the money path (deposit intent, withdrawal intent,
prepare, submit, refresh, cancel, idempotency key lifecycle, ledger replay,
position attribution), of every BFF route in the module, and of the DvP
leg/close handlers; plus scripted sweeps for injection and exfiltration sinks
(`dangerouslySetInnerHTML`, `innerHTML`, `eval`, `postMessage`, storage and
cookie access, external `fetch`, image/link sources, redirects) across the
module, and verification of the mechanical invariants the repo enforces
(action registry, movement waists, module gates, tenant-scope SQL).

## Result

**No medium- or higher-severity findings.** No code changes were required.
The low/informational notes at the end restate hardening follow-ups already on
record; none is exploitable as a loss-of-funds or exfiltration path.

## What was verified sound (loss of funds)

- **Idempotency (replay safety).** Every Earn mutation is sent under a key
  claimed from a persisted store (`earn-operation-keys.ts` over
  `idempotency-key-store.ts`) before the request leaves the browser, scoped to
  user+org, refused outright when the browser cannot persist it (428) on money
  routes, and retired only on a success/replay/422 answer
  (`moneyAnswerRetiresKey`). Wire amounts, Max's share quantity and the quote
  floor are frozen with the key (the floor memo resubmits the floor the key was
  minted with), so a live quote or balance change cannot alter a retained
  request. The API requires the key on every money route
  (`idempotent({ key: "required" })` on submit/refresh/cancel and the prepare
  step behind `authorize`), dedupes concurrent identical submissions, and
  answers replays from the operation's own row.
- **Amounts and units.** All money math is exact-decimal string arithmetic
  (`earn-decimal.ts`, `@sdp/payments/decimal`, u64 atoms at the builder); no
  float money in any path reviewed. Withdrawal limits take free shares only
  (`withdrawableShares`); Max sends `all` or exact shares so SDP reads the live
  balance rather than converting through a token estimate; token proration
  floors (`prorateDecimalAmount`). Unread or unparseable values fail closed
  ("cannot compare" ⇒ do not offer), and a stale mint's metadata cannot rescale
  a typed amount (`usePastedMint` tags answers by address and derives during
  render, so a previous mint's decimals are unreadable by construction).
- **Slippage.** Deposits and withdrawals send whole basis points parsed from
  digits (`percentTextToBps`), clamped client-side to the API's range and
  re-validated server-side; a required quote floor fails closed when quoting is
  unavailable; a missing policy sends no tolerance rather than an earlier
  quote's.
- **Withdrawal authorization.** The position is resolved inside the caller's
  org+environment (owner rows also by project), its custody wallet is resolved
  from the position's own record and asserted against the key's wallet scope,
  and the live holding is re-read before any build, refusing when the token
  mint, share mint or cluster changed under the stored row. Shares requested are
  capped at shares held; token amounts convert through the live token value or
  fail. Refresh re-authorizes the stored intent rather than trusting the caller.
- **Deposit admission, twice.** Preparation (`assertVaultDepositAdmissible`) and
  acceptance (`assertRecordedStrategyDepositAdmitted` at submit) each re-run the
  shelf check, deposit style, provider registration, environment capability,
  project provider rule and jurisdiction gate; a strategy pulled from the shelf
  after preparation refuses at submit. Exits never run these (ADR 0002), so a
  delisting cannot trap funds.
- **Signing waists.** Custody signers are derived server-side from the
  position's wallet within the caller's org+project wallet list; callers cannot
  name a signer or, for custody wallets, a fee payer; owner requests name only
  their own address as co-signer, and sponsorship is charged through the budget
  service against the caller's own project. Preparation never signs or
  broadcasts; submission re-admits money-in and re-checks jurisdiction.
- **Cancellation.** One Cancel path (`canCancel` + `earn.manage` +
  `POST /v1/operations/{id}/cancel`), idempotent, replayed from the
  cancellation's own record, with the held-withdrawal branch re-authorizing the
  take-back as the money movement it is. No second UI route to cancel or
  recover.
- **DvP.** Leg actions (fund/reclaim) require custody of that side's party
  address in the caller's org and re-read the wallet from the database before
  signing (`resolveLegAction`), with per-press Idempotency-Keys and metered
  quotas; close actions (settle/cancel) resolve the trade inside the caller's
  org+project and sign with the trade's own project settlement wallet, also
  scope-asserted. Escrow state is re-observed from the cluster before refusals
  answer, and the on-chain program remains the final authority on who can sign.

## What was verified sound (data exfiltration)

- **Tenant isolation.** The BFF authenticates (Clerk session), requires the
  active organization, and requires the tab's `x-project-id`; it forwards no
  client header bag (server-owned auth/project/trace, plus the one forwarded
  Idempotency-Key and the whitelisted `sdp-operation-features` tokens), and each
  route whitelists query parameters (unknown or repeated ⇒ 400). The API
  re-verifies membership, and every query reviewed — operations list and batch
  `operationIds` poll, single operation, positions (custody and address legs),
  customer totals/reference, DvP trades — is scoped by
  organization+project+environment; cross-tenant ids answer 404, and the
  inbound-trades list takes no parameters so it cannot become an enumeration
  oracle.
- **Renderer sinks.** No `dangerouslySetInnerHTML`/`innerHTML`/`eval` in module
  code (test fixtures only); provider- and customer-supplied strings render as
  text. Token marks use bundled logos, and issuer-supplied logo URLs must be
  credential-free https (`isRenderableLogoUrl`).
- **Egress.** The only external navigations are https-validated provider URLs —
  discovery `termsUrl` is `z.url({ protocol: /^https$/ })` at the shared
  schema, the deposit-eligibility onboarding URL is re-validated https at the
  client boundary (`earn-response-schemas.ts`), and the custody handoff is
  gated by `isHttpsUrl` at render — plus `explorer.solana.com` links built from
  a constant origin with encoded parameters, whose optional `customUrl` comes
  from a dedicated build-time variable, deliberately never the keyed RPC URL.
  `window.open` is always called with `noopener,noreferrer`.
- **Cache/store scoping.** The SWR cache is recreated per session+project;
  idempotency keys are scoped per user+org; the cross-page submissions store is
  ended when the tab leaves the project. No secrets reach the client: the Embed
  snippets embed only the public API base URL, and hidden quote details are
  stripped from operation responses at the BFF (`browserResponse`).

## Low-severity notes (no fix required; carried for hardening follow-up)

1. `proxyToSdpApi` forwards the browser's `Idempotency-Key` verbatim — no
   format/length check at the BFF (upstream validation is the only guard).
   Defense-in-depth; `Headers` construction blocks CRLF, so no injection.
2. `proxyFailure` returns internal `error.message` text (e.g. configuration
   error strings) to authenticated dashboard users on 500. Minor information
   disclosure; a generic message would be safer.
3. Upstream `trade.id` is interpolated unencoded into in-app hrefs in
   `use-dvp-create-submit.ts` (contrast the encoded trade id in
   `use-dvp-trade-actions.ts`). Trade ids are server/on-chain-generated
   base58 addresses, so this is consistency, not exploitability.
4. DvP settle/cancel send no Idempotency-Key; replay safety rests on the trade
   state machine (both are terminal transitions) and the
   `runDvpCloseOnce` attempt record rather than a persisted key. Deliberate per
   the route comments (PRO-1993), but worth revisiting if settle ever becomes
   multi-step.

# Treasury Solutions (Markets) security audit — 2026-12-29

Scope: the Treasury Solutions dashboard page — the Markets overview
(`apps/sdp-web/src/app/(session)/dashboard/[projectId]/markets/markets-overview*`), the Earn
workspace behind it (`markets/earn/**`), the dashboard API proxies it calls
(`apps/sdp-web/src/app/api/dashboard/markets/**`), the shared transports under
`apps/sdp-web/src/lib` it depends on, and the API-side Earn routes and shared operations
lifecycle (`apps/sdp-api/src/routes/earn/**`, `apps/sdp-api/src/routes/operations/**`) — audited
for loss-of-funds and data-exfiltration risks at `6f6af49f1` (`feat(earn): show every stablecoin
amount in dollars`). Findings were re-derived from the tree independently.

## Findings fixed on this branch

- **Medium — the primary vault-positions read parsed the BFF response with a bare `as T` cast**
  (`markets/earn/earn-data.ts`, `requestJson<T>` → `fetchAllPositionPages` →
  `fetchEarnVaultPositions`). This is the read behind the treasury page's hero figure, the
  Strategies tab's holdings tables and the withdraw flow's confirmation-freshness verification.
  Every sibling boundary on the same page parses (`earnCorePositionSchema` for the client list and
  detail reads, discovery, funding wallets, customer summary, operations feed, customer totals),
  and the file's own invariant says a failed or malformed read cannot become a partial portfolio.
  Each page's positions, `hasMore` and `nextCursor` now parse against `earnCorePositionSchema` and
  refuse the read on failure ("Invalid vault positions response"); the summary and balance-read
  context keep their deliberate downstream tolerances. A unit test pins the refusal.
- **Medium — the custody approval handoff rendered any https URL as "Open {provider}"**
  (`markets/earn/earn-custody-approval.ts`). The wire's `handoffUrl` is `z.url()` (any scheme), so
  a credential-bearing URL like `https://real-provider@attacker.example/` navigated the operator
  to a host the provider never named under the provider's label — a custody-credential
  harvesting vector. The render gate now requires a credential-free https URL through the shared
  `src/lib/https-url.ts#isHttpsUrl`, and the toast tests pin the refusal.
- **Medium — the deposit-eligibility onboarding link rendered the wire's untyped `url` string as
  a bare `<a href>`** (`markets/earn/earn-provider-onboarding-link.tsx`). Every other API-provided
  URL on the Earn surface is verified at its render boundary; this one reached the `href`
  unverified, so `javascript:`/`data:`/credential-bearing values (the discovery boundary schema
  accepts credential-bearing https) rendered as "Start onboarding with {issuer}". The link now
  renders only for a credential-free https destination, with a unit test pinning the refusal.

## Verified invariants (re-derived on this tree)

- **Money flows cannot be redirected or double-spent from the browser.** Withdrawal intents carry
  no destination (the payout goes to the position's own custody wallet, server-derived); payout
  mints come from the cluster's approved swap list; submit binds the reviewed transaction bytes;
  every Earn mutation mints one persisted idempotency key per action whose fingerprint covers
  every intent field, refuses to send when the key cannot be persisted, and retries re-send the
  first attempt's stored intent. The API re-checks admission, cluster, balance and eligibility at
  prepare, and cancellation can only release a request back to its own authorized position.
- **Fail-closed figures.** An unreadable holding, unparseable amount or uncertified vocabulary
  withholds a figure rather than showing a short one; totals that would include an unread
  position read "could not read"; the overview shows zero only when both figures are known-empty
  and no money is on the move. Money math is exact fixed-point; floats are display-only.
- **Proxy and tenant isolation.** `proxyEarnCore` allow-lists query parameters and forwards fixed
  paths; the BFF attaches the session, active organization and the URL-derived project id; every
  API-side Earn route declares one action (`earn.read`/`earn.execute`/`earn.manage`), repositories
  scope by organization, project and environment, and customer routes refuse API keys. Cancel
  source, reviewed-build action and refresh route choices are all re-asserted server-side.
- **No exfiltration channels on the page.** No `dangerouslySetInnerHTML`, `eval`, `sendBeacon`,
  `WebSocket`, `postMessage` or `document.cookie` in production code; no third-party hosts
  (all reads go through same-origin `/api/dashboard/*`); explorer links are fixed-origin with
  encoded parameters and never embed an RPC credential; API keys reach the client only as a
  boolean; integration snippets read the key from the partner's own environment variable.

## Observations below the fix bar (low / informational)

- `requestJson<T>` still casts the response envelope itself; positions — the only money-bearing
  payload off this helper — are now parsed, and a future reader of another collection off this
  helper should parse at its own boundary.
- The deposit-eligibility summary envelope and balance-read context are observed with
  `safeParse` and dropped on failure rather than refusing the read; downstream figures withhold,
  so the worst case is a dash, not a wrong figure. Deliberate.

## Verification

- `pnpm typecheck`, `pnpm lint`, `/home/cutbow/ray-dev-agents/target/release/sdp-test-gate pnpm
  test` (443 files, 4763 tests) and `pnpm exec react-doctor --verbose --scope changed --base
  origin/main --project sdp-web,sdp-docs` all pass on this branch.

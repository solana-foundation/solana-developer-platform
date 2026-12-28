# Treasury Solutions (Markets) security audit — 2026-12-28

Owner: `@solana-foundation/sdp-maintainers`

Scope: the Treasury Solutions dashboard page — the Markets overview
(`apps/sdp-web/src/app/(session)/dashboard/[projectId]/markets/markets-overview*`) and the Earn
workspace and holdings reads behind it (`markets/earn/**`, including `earn-data.ts`'s live
positions pipeline), the dashboard API proxies it calls
(`apps/sdp-web/src/app/api/dashboard/markets/**`, `apps/sdp-web/src/app/api/dashboard/operations/**`)
and the dashboard data transports under `apps/sdp-web/src/lib` it depends on — audited for
loss-of-funds and data-exfiltration risks at `74c89163b` (`fix(earn): show one short status per
movement on every surface`). Findings were re-derived from the tree independently; no prior
audit record was on `main` at the pin.

## Finding fixed on this branch

**Medium — the primary vault-positions read parsed the BFF response with a bare `as T` cast**
(`markets/earn/earn-data.ts`, `requestJson<T>` → `fetchAllPositionPages` → `fetchEarnVaultPositions`).
This is the read behind the treasury page's hero figure, the Strategies tab's holdings tables and
the withdraw flow's confirmation-freshness verification. Every sibling boundary on the same page —
`earnDashboardClient.positions`/`position` (`earnCorePositionSchema`), strategy discovery
(`earnDiscoveryResponseSchema`), funding wallets (`earnFundingWalletSchema`), the customer summary
(`earnCoreSummarySchema`), the operations feed (`operationsPage`) — parses its response, and the
file's own invariant says a failed or malformed read cannot become a partial portfolio. An
unvalidated page could put a malformed or older upstream answer's mints, wallet identities and
amounts on a money surface. The read now parses every page's positions, `hasMore` and `nextCursor`
against `earnCorePositionSchema` (the detail read's own contract) and refuses the read on failure
("Invalid vault positions response"), with a unit test pinning the refusal. The summary and
balance-read context keep their existing deliberate tolerances (`safeParse` with fail-closed
downstream handling).

## Verified invariants (re-derived on this tree)

| Invariant                                             | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The page renders no unvalidated wire data             | Every other read the page makes is schema-parsed at its boundary: positions detail and the client list read (`earnCorePositionSchema`), the shelf (`earnDiscoveryResponseSchema`), funding wallets and their live balances (`earnFundingWalletSchema`, `fundingWalletBalanceResponseSchema`), the customer summary (`earnCoreSummarySchema`), the operations feed (`operationsPage`), customer totals (`customerTotalsSchema`), deposit eligibility (`earnDepositEligibilitySchema`). With the fix above, the raw-cast hole in the primary positions read is closed.                                                                                                                                                          |
| Money math is fail-closed                             | `summarizeHoldingsAllocation` computes every hero figure from one result: an unreadable wallet, unparseable amount or uncertified share-mint vocabulary makes the affected figure `undefined`, never `0` (`holdings-allocation.ts`). A read that cannot certify the portfolio withholds its summary and carries the last certified one (`mergedSummary`); a zero state requires both figures known and empty and no money on the move (`resolveMarketsHeroState`).                                                                                                                                                                                                                                                            |
| The dashboard proxy refuses anything not allow-listed | `proxyEarnCore` rejects unknown or repeated query parameters with 400 and forwards a fixed path with encoded dynamic segments (`encodeURIComponent` on every `[param]` route); DvP's list validates `limit` (1..100, integer) and forwards nothing else. `proxyToSdpApi` requires a Clerk session, an active organization and the `x-project-id` header, and never copies the incoming header bag — auth, project and tracing stay server-owned; only the caller's Idempotency-Key is forwarded on mutations.                                                                                                                                                                                                                 |
| Mutations cannot double-spend from the browser        | Every Earn mutation (`earn/deposit`, `earn/withdraw`, `operations/:id/{submit,refresh,cancel}`) goes through `sendUnderActionKey`: one Idempotency-Key per user action, kept in storage before the request goes out, retired only by a readable backend answer; a money route whose key cannot be persisted is refused outright (428). DvP manages its own keys by design (a fresh key per fund/reclaim press, none on settle/cancel).                                                                                                                                                                                                                                                                                        |
| No exfiltration vectors on the page                   | Directory-wide sweep of the Markets surface: no `dangerouslySetInnerHTML`, `eval`, `sendBeacon`, `WebSocket`, `EventSource`, `postMessage`, `document.write` or `document.cookie` in production code. The only `window.open` sites are the custody handoff (`handoffUrl` pinned to https before render, `earn-custody-approval.ts`) and fixed-origin Explorer links (`explorerTxUrl`), both `noopener,noreferrer`; toast hrefs are internal routes or explorer URLs built from a server signature, never raw API-provided URLs. `NEXT_PUBLIC_SOLANA_EXPLORER_RPC_URL` is deliberately separate from provider RPC URLs so an API key cannot reach a public href. sessionStorage holds only idempotency keys and replay claims. |
| Tenant scoping holds end to end                       | The BFF relays the tab's project id unchecked and sdp-api's project context is the authority; operations answers are projected per principal (`operationSuccess` drops `transactionSummary` for dashboard sessions, wallet-narrows it for API keys) with replay bodies filtered the same way (`operationReplayBody`).                                                                                                                                                                                                                                                                                                                                                                                                         |

## Observations below the fix bar (low / informational)

- The summary envelope is observed with `safeParse` and dropped on failure rather than refusing
  the read; downstream figures withhold (fail closed), so the worst case is a dash, not a wrong
  figure. Deliberate, and unchanged by the fix.
- The client-side `as T` in `requestJson<T>` remains for the envelope itself; positions, the only
  money-bearing part, are now parsed. A future reader of another collection off this helper should
  parse at its own boundary.

## Verification

- `pnpm --filter sdp-web exec vitest run` on the touched file: 28 passed, including the new
  boundary-refusal test.
- `pnpm lint`, `pnpm typecheck`, the full suite via the host's shared test gate
  (`sdp-test-gate pnpm test`), and `react-doctor --verbose --scope changed --base origin/main
  --project sdp-web,sdp-docs` run on this tree; results recorded in the branch's final state.

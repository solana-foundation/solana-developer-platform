# Treasury Solutions (Markets) security audit — 2026-12-18

Owner: `@solana-foundation/sdp-maintainers`

Scope: the Treasury Solutions dashboard page — the Markets overview and the Earn workspace
(`apps/sdp-web/src/app/(session)/dashboard/[projectId]/markets/earn/**`) — its dashboard API
proxies (`apps/sdp-web/src/app/api/dashboard/markets/earn/**`,
`apps/sdp-web/src/app/api/dashboard/operations/**`) and the API-side money paths behind it,
audited for loss-of-funds and data-exfiltration risks at `a7731f6eb` (release 0.92.0). The
previous audit of the same surface was recorded at `61795c9f4`
(`markets-treasury-audit-2026-12-16.md`); 14 commits have touched the Markets/Earn surface
since. No medium-or-higher severity finding was produced; this record captures what was
verified on current main.

## What changed since the last audit

Withdrawals can pay out in another stablecoin (#3296, `23717bd98`), with the payout minimum
dropped on vault exits (#3310, `b071706a9`); deposits and withdrawals broadcast by wallets
directly can be recovered (#3287, `56512705e`); settlement verification and redemption-recovery
approval were bound together (#3288, `39b12765f`); ledger-backed Activity landed (#3313,
`a03f5bc2f`); customer balances were scoped to deposit routes (#3284, `6d7a5c1b1`); backoffice
deposit pauses (#3289, `3b6269dc4`); v1 transaction builds behind an off-by-default release
switch (#3259, `5e450803e`); funding-swap rows (#3293), unavailable-swap hiding and quoted-rate
display (#3252), preflight-rejection logging with a 400 for invoked fee payers (#3282),
submission toasts (#3230), and one valued balance total (#3267).

## Verified invariants (re-checked on current main)

| Invariant                                                  | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Payout swaps are gated end to end                          | The payout-swap path is off unless `EARN_PAYOUT_SWAP_ENABLED` gates it; providers that hold one (`23717bd98`) run a memory-snapshot balance check on the Lighthouse custody client so a swap that cannot be proven to leave the vault balance intact refuses; PostgreSQL CHECK constraints pin the swap's presence to the routes that declare it. `swapsPayout` (`earn-movement-status.ts`) reads the swap only from prepared terms — a `payoutMint` naming the deposit token prepares a plain withdrawal — and `deliveredAmount` credits a swapped payout only from `settledPayout`, never the exit's deposit-token amount.                                                                                                                            |
| Settlement is credited only on chain-verified receipts     | Re-verified on the newest code (`owner-transaction-receipt.ts`, `withdrawal-credit.ts`): settlement requires a signature match over the prepared bytes and a finalized destination receipt; the wallet-broadcast recovery branch (`56512705e`) demands the same proof shape before it marks a deposit or withdrawal recovered, and a recovery route is never picked automatically for a caller.                                                                                                                                                                                                                                                                                                                                                         |
| Redemption recovery approval is bound to its route         | `earn-custody-approval.ts` validates the API-supplied `handoffUrl` https-only before any handoff, and `39b12765f` binds the approval to the selected route so one route's approval cannot ride another.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Dashboard-only fields stay dashboard-only                  | `read-schemas.ts` selects `earnDashboardPositionsQuerySchema` (which carries `includePayoutSuggestions`) only when `getAuth(c).authType === "clerk"` (`read.ts:569`); API keys get the strict base schema, so no credential class can read another's richer surface.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Tenant scoping held on the new/changed reads               | `6d7a5c1b1` narrows customer-balance positions to those with deposit evidence while keeping the organization/project/environment/owner predicates and fully parameterized SQL; the dashboard's earn routes still funnel through `proxyEarnCore` → `proxyToSdpApi` (Clerk `auth()` enforced, allow-listed query keys, `encodeURIComponent` on every dynamic segment), and the `earn.route-authz-matrix` pinning still fails an undeclared route.                                                                                                                                                                                                                                                                                                         |
| Client amounts stay exact                                  | Money math remains decimal-string/bigint across the surface (`earn-amount.ts`, `earn-decimal.ts`, `holdings-allocation.ts` bigint allocation with poisonous unavailability); the float sweep on current main found every `Number()`/`toFixed` use display-only (formatting, sorting) or strictly-bounded integer bps parsing (`earn-slippage.ts`, 0..500, no floats). A missing result never falls back to the ask (`formatMovementTickerAmount` → "—"), and recovery routes without a proof read as unknown rather than returned.                                                                                                                                                                                                                      |
| Deposit availability fails closed on the new pause control | The backoffice pause (`3b6269dc4`) is a zod-strict operator command written inside a system-audit transaction (resume fenced by its `pauseRunId`); the dashboard's `earn-deposit-availability.ts` and the record band treat an unavailable or paused strategy as closed, and no client path can lift a pause.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| No exfiltration vectors                                    | Directory-wide re-sweep of the Markets surface on current main: no `dangerouslySetInnerHTML`, `eval`, `sendBeacon`, `WebSocket`, `postMessage` or location assignment in production code; every browser call goes through the same-origin `/api/*` chokepoints; the only external origins are the fixed Explorer link and API-supplied URLs validated https-only at a schema boundary (`depositEligibilityOnboarding.url` is `z.url({ protocol: /^https$/ })` in `earn-response-schemas.ts` — the 12-16 note's defense-in-depth gap), all `noopener noreferrer`; sessionStorage holds only idempotency keys and fingerprints; clipboard writes are user-initiated on-chain data. Needs-action rows render API error messages as React text, never HTML. |

## Observations below the fix bar (low / informational)

- No upper bound on a single deposit's or withdrawal's size: amount ceilings come from
  strategy/vault rules only, and the client and proxy routes add no per-request cap. Abuse of
  this is bounded by authenticated access, the custody wallets' own balances and rate limits;
  a per-movement ceiling is an API-wide product policy, not a Markets defect.
- `POST /v1/earn/withdraw` does not run the metered quota the deposit path has, so one
  credential can prepare withdrawals at a higher rate than deposits. Same class: a policy
  decision for the API surface, fail-safe with respect to funds (it costs the caller nothing
  and moves nothing without a signature).

## Verification

- `pnpm install`, `pnpm lint`, `pnpm typecheck`, the full suite via the host's shared test
  gate (`sdp-test-gate pnpm test`), and `react-doctor --verbose --scope changed --base
  origin/main --project sdp-web,sdp-docs` run on this tree; results recorded in the branch's
  final state.
- No API-contract change is made by this branch; the only file is this record, so no docs
  surfaces move with it.

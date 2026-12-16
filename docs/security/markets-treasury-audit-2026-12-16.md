# Treasury Solutions (Markets) security audit — 2026-12-16

Owner: `@solana-foundation/sdp-maintainers`

Scope: the Treasury Solutions dashboard page — the Markets overview and the Earn workspace
(after the dashboard redesign, which removed the `treasury-solutions` route) — and the money
paths behind it, audited for loss-of-funds and data-exfiltration risks at `61795c9f4`. A
previous re-audit of the same surface was taken at `ed42b06c6` (recorded in the
`audit/markets-treasury-security-…` branch); 15 commits have touched the dashboard surface
since, plus the API-side settlement, exposure and sponsorship work. No medium-or-higher
severity finding was produced; this record captures what was verified on current main.

## What changed since the last audit

Dashboard: settlement-precision rework across formats, amounts and quote reviews (#3234),
customer-balance watches on prepared deposits (#3264), receipt-token marking (#3266), net
earnings consistency (#3262) with a ledger-margin-aligned earnings poll, an Overview balance
that stays current while the page is open (#3225), precise balances with sooner earnings
refreshes (#3233), frozen WisdomTree fund deposits blocked in the UI (#3224), vault-rule
matched deposit/withdrawal checks (#3226), Overview counting Earn deposits (#3227), and the
list-page design rework for Holdings (#3270). API: settlement receipt verification with
per-quote negotiation and a `quote_details` split from operation terms (#3234,
migration 0301), the customer-route watch cron and repository (#3264, migrations 0299/0300
with row-level security), expired-movement absence proofs on every endpoint (#3249), verified
withdrawal payouts subtracted from vault exposure (#3255, migration 0298), Kora sponsorship
gates for Jupiter Lend and funding swaps (#3231), oversized sponsored Kamino deposit
compression (#3222), concurrent composition refresh deadlock fix (#3258), and async Fireblocks
program calls with a submission verifier (#3176).

## Verified invariants (re-checked on current main)

| Invariant | Evidence |
| --- | --- |
| Every route is gated | `routes/earn/index.ts` keeps `unifiedAuthMiddleware` → module gate → project context → `requireAction`; deposit/withdraw run `authorize` → `idempotent({ key: "required" })` in the mandated order; `routes/operations/index.ts` keeps `requireAction("earn.read"/"earn.execute"/"earn.manage")` on every route it serves. The pinned matrix test (`earn.route-authz-matrix.test.ts`) fails any undeclared route, so the new customer-route surface cannot ship ungated. |
| Tenant scoping on the new watch surface | `cron/earn-customer-routes.ts` is a cluster-scoped cron, not an HTTP surface; its repository is fully parameterized (`sqlLiteralList` interpolates compile-time enum constants only), `claimCustomerRoutes` filters by environment, open statuses, known providers, orgs that may authenticate, and `watchEarnCustomerRoute` inserts only under `organization_id`/`project_id`/`environment`/`owner_address` predicates inside authorized operation writes. Migration 0299 adds `FORCE ROW LEVEL SECURITY` with the `sdp_tenant_isolation` policy and a project FK. The read path (`core/read.ts` `includeCustomerRoutes`) resolves scope from `getAuth(c)` plus the required project id; dashboard routes forward only allowlisted, non-repeated query keys (`core-proxy.ts`). |
| Prepared builds cannot be replayed across tenants or versions | `strategy-transactions.service.ts` consumption still re-verifies id, org, project, custody wallet and environment `FOR UPDATE`, and the replay branch re-checks movement scope against the exact signed bytes. The async-custody addition (#3176) independently verifies wallet id, movement kind, source binding and the message fingerprint against the prepared build, and takes only receipts whose verification status is `verified`/`refused`/`failed`. |
| Settlement is credited only on chain-verified receipts | `verifyProviderDelivery` (`provider-settlement.service.ts`) requires identity match (source signature, owner, mint), a finalized successful destination receipt after the source slot carrying the provider program and required account, then `tokenBalanceEvidence`. The recorded settlement amount is the chain-observed delta, never the provider's claim; a provider-expected amount must equal it in exact base units or the movement stays pending (`provider_amount_mismatch`); any identity failure holds the movement for investigation. Receipt decimals are pinned to the well-known registry for known mints, and "no credit" is distinct from zero. |
| Exposure subtracts verified payouts only | The withdrawal branch of the net-exposure view (migration 0298, #3255) subtracts only `finalized` rows with a settled amount proven by an observed landed transaction or a fulfilled queue request's individual receipt; there is no caller-reachable write to `token_amount_settled` or `assets_paid` (the repository assert restricts the column to finalization). Unreadable settlement clocks fail toward reserving. |
| Sponsorship stays bounded | `isEarnVaultSponsorshipEnabled` remains fail-closed on master flag, per-cluster Kora endpoint, provider allowlist, movement allowlist and (mainnet) excludes swap-funded deposits; #3231 adds per-provider opt-ins that default off. Owner-address sources get no sponsor (`core/prepare.ts` resolves sponsorship only for custody-wallet sources); sponsored swaps restrict venues to an allowlist, zod-validate the build, forbid the fee payer among swap accounts, and re-verify the final simulated instruction trace against the allowlist. Compression (#3222) re-binds only memo/lookup-table choice — deposit amount, `min_shares_out` and swap floor stay pinned by `requireAcceptedPlan`, and a still-oversized plan is refused, never silently altered; the full simulation runs after compression and sign-time sponsorship re-resolution conflicts on drift. |
| Client amounts and fingerprints stay exact | Every new client amount path is decimal-string math (`earn-amount.ts`, `earn-decimal.ts`), never a float; `prorateDecimalAmount` rounds down at the mint's decimals, so a Max estimate is never more than is free. The withdrawal fingerprint includes the tolerance as sent (`null` when omitted), Max's kind and shares, the route and the unit; `withdrawAmountRefresh` clears a Max whose shares no longer match the live offer, so stale "All"/shares intents cannot ride new terms. `send()` re-validates the form, blocks over-free amounts and invalid tolerances at submit, and the deposit path drops eligibility on a failed 409 recheck (`use-earn-deposit-eligibility.ts`), keeping Review closed. |
| Slippage is bounded at both ends | The client clamps to 0..`EARN_SWAP_MAX_SLIPPAGE_BPS` in integer basis points (`earn-slippage.ts`, no floats); an omitted intent tolerance resolves server-side to the provider policy's default (`prepare.ts:399`, `strategy-queued-operations.service.ts:394`) and `strategyOutputFloor` refuses anything outside 0..max. |
| Chain freshness and fail-closed balances | Position and wallet reads still carry `minimumSlot` proofs the API validates strictly; allocation poisons on any unreadable input; the balance schemas are shared with the wallets seam without loosening (`custodyWalletTokenBalanceSchema`, amounts stay strings). Movement display never falls back from a missing result to the ask ("amountUnknown"), and recovery routes without a proof read as unknown rather than returned (`earn-movement-status.ts`). |
| No exfiltration vectors | Directory-wide sweep of the Markets surface on current main: no `dangerouslySetInnerHTML`, `innerHTML`, `eval`, `new Function`, `sendBeacon`, `EventSource`, `WebSocket`, `postMessage`, `location` assignment or `FormData` exfil in production code. Every browser call goes through the same-origin `/api/*` chokepoints (`dashboard-fetch.ts`; `earn-dashboard-client.ts` rewrites only known `/v1/*` paths and throws on anything else); all 13 route handlers use fixed upstream path literals with `encodeURIComponent` on dynamic segments and an env-only upstream origin; no redirect/rewrite exists. The only external origins are a fixed `https://explorer.solana.com` (path `encodeURIComponent`ed) and API-supplied URLs validated https-only at a schema or render boundary (`termsUrl`, `handoffUrl`, onboarding links, logos), all `noopener noreferrer`. No token, key, signed transaction or seed material is stored or logged: the bearer token travels only in the server-side `Authorization` header, the Idempotency-Key only in a header, and sessionStorage holds only retry keys plus digests. |

## Observations below the fix bar (low / informational)

- `provider-settlement.service.ts:100-105` — when a provider-reported expected amount carries
  precision the receipt's decimals cannot represent (registry-absent mint, decimals
  disagreement), `acceptTokenAmount` throws `TokenAmountError` rather than
  `ProviderSettlementMismatchError`, so the reconciliation treats it as a transient failure and
  retries instead of holding the movement for investigation. Fail-closed — it never settles on
  wrong evidence — but a decimals disagreement wedges one movement's settlement as a retry loop
  instead of raising an operator hold. Provider clients canonicalize `expectedAmount` at the
  source today, so this needs a provider-vs-chain disagreement to trigger.
- `earn-operation-review.tsx:899` / `earn-transaction-section.tsx` — `new URL(handoffUrl)` runs
  unguarded inside JSX. The wire schema is `z.url()`, which rejects what `new URL` rejects, so a
  malformed payload should already be refused; if one ever arrived, the throw is a
  denial-of-render into the route error boundary, not an injection.
- `earn-provider-access.server.ts:25` — the caught error of a failed provider-access read is
  logged with `console.error` and a `SdpApiResponseError` message embeds the upstream body:
  server-side logs of the org's own error response only; fails closed.

## Verification

- `pnpm lint`, `pnpm typecheck` and the test-gated full suite (via the host's shared test gate)
  run on this tree; results recorded in the branch's final state.
- `react-doctor --verbose --scope changed --base origin/main --project sdp-web,sdp-docs` — the
  changed file is this record, outside both projects: no diagnostics.

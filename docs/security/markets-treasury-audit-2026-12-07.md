# Treasury Solutions (Markets) security audit — 2026-12-07

Owner: `@solana-foundation/sdp-maintainers`

Scope: the Treasury Solutions dashboard page and the money paths behind it, audited for
loss-of-funds and data-exfiltration risks at `33857ac27`. No medium-or-higher severity
finding was produced; this record captures what was verified and the evidence.

## Surfaces reviewed

- Dashboard page: `apps/sdp-web/src/app/(session)/dashboard/[projectId]/markets/treasury-solutions/`
  (workspace, balances hook, allocation, vault balance, layout, route), the shared Earn core
  action modal and operation components under `markets/earn/`, and the client data layer
  (`earn-core-data.ts`, `earn-client.ts`, `dashboard-fetch.ts`, `idempotency-key-store.ts`,
  `earn-operation-observer.ts`).
- Web proxy routes under `apps/sdp-web/src/app/api/dashboard/markets/earn/` (positions,
  discovery, deposit, withdraw).
- API routes and services: `apps/sdp-api/src/routes/earn/` (route gates, `core/prepare.ts`,
  `core/read.ts`, `position-detail.ts`, `position-hydration.ts`, `position-discovery.ts`,
  `discovered-position.ts`, `handlers/admission.ts`, `wallet-scope.ts`) and
  `services/earn/strategy-queued-operations.service.ts`, `vault-balance-read-context.ts`.

## Verified invariants

| Invariant | Evidence |
| --- | --- |
| Every route is gated | Earn routes run `requireAction("earn.read"/"earn.execute")` and `authorize`; mutating money routes run `idempotent({ key: "required" })`. API keys hold explicit grants only (no role, no wildcard, never administration or `configure`). |
| Tenant scoping on reads | Position list and detail queries bind `organizationId`, `projectId` and environment; custody sources resolve through `listReadableEarnWallets`; `ownerAddress` reads are scoped by `sourceType=address`. |
| Discovered locators are not authorization | `earn_discovered_*` IDs are explicitly "never authorization, ownership proof, or a stored claim": wallet sources must be in the caller's readable wallets, a tracked row is preferred, and a discovered holding is shown only while its live read is non-empty (404) and readable (503 otherwise). |
| Withdrawal routing follows ADR 0013 | `selectStrategyWithdrawal` prepares the first open exit, instant before delayed, lists the rest in the terms, never auto-picks a recovery (one that pays nothing waits for the caller), and stops with a 503 on an exit it cannot read, so an outage never silently moves anyone onto a slower route. Closed exits are logged. |
| Prepared builds cannot be replayed across tenants | `requirePreparedQueuedStrategyTransaction` re-verifies organization, project, environment and custody wallet before any submit; source/fee-payer mismatches conflict. |
| The "All" withdrawal intent resolves server-side | The client never computes total share amounts for withdrawal; the server resolves the position's full balance when preparing. |
| Idempotency and version binding | Durable idempotency keys (`durableKey`/operation keys) survive reloads; submission is bound to the reviewed action and version (`actionId` + `version`), so stale terms cannot be executed. |
| Slippage is bounded | Slippage is validated to 0..`EARN_SWAP_MAX_SLIPPAGE_BPS`; output minimums come from the provider's own floor policy (`earnWithdrawSlippageFloor`). |
| Chain freshness proofs | Position and wallet balance reads carry `minimumSlot` proofs (`resolveVaultBalanceReadContext`); the wallet-balance route validates `minimumSlot` strictly. |
| Balance display fails closed | An unavailable or unproven balance renders as unavailable, never as zero ("unavailable is poisonous"); a partial portfolio is never shown as complete. |
| Deposit admission order | `assertVaultDepositAdmissible` runs the Earn shelf, deposit style, provider registration, environment capability, project provider rule and jurisdiction in order; exits never call deposit admission (ADR 0002). |
| No exfiltration vectors | No `dangerouslySetInnerHTML`, `innerHTML`, `sendBeacon`, `postMessage`, dynamic `eval`, or absolute-URL `fetch` in the audited dashboard surface; provider handoff URLs force `https` with `noopener noreferrer`; explorer links build on a fixed origin with `encodeURIComponent`; strategy detail source links are static copy. |

## Residuals (documented upstream, not new)

- Delisted strategy share mints can make the `complete` vocabulary a floor on trust in
  `treasury-allocation.ts`; tracked upstream as PRO-1741.
- Biome reports pre-existing `noUndeclaredEnvVars` warnings in `.github/scripts/*.mjs`
  (CI tooling only; unrelated to the audited product surface).

## Verification

- `pnpm lint` (52 pre-existing warnings, all in `.github/scripts`, none in audited code)
- `pnpm typecheck` (33/33 tasks)
- Test-gated full `pnpm test` (31/31 tasks) plus the treasury suite (5 files, 133 tests)
- `react-doctor --scope changed --base origin/main --project sdp-web,sdp-docs` (no changed source files)

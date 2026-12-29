# Treasury Solutions (Markets) security audit — 2026-12-29

Owner: `@solana-foundation/sdp-maintainers`

Scope: the Treasury Solutions dashboard page — the Markets overview and the Earn workspace
(`apps/sdp-web/src/app/(session)/dashboard/[projectId]/markets/**`) — its dashboard API
proxies (`apps/sdp-web/src/app/api/dashboard/markets/**`,
`apps/sdp-web/src/app/api/dashboard/operations/**`, including the DvP trade actions) and the
API-side money paths behind it (`apps/sdp-api/src/routes/earn/**`,
`apps/sdp-api/src/routes/operations/**`, `apps/sdp-api/src/services/earn/**`,
`packages/sdp-{earn,hastra,plume,veda,wisdomtree,kamino,fee-payment}/**`), audited for
loss-of-funds and data-exfiltration risks at `74c89163b` (`v0.92.0-51`). The previous audit
of the same surface is recorded on its own branch as `markets-treasury-audit-2026-12-22.md`
(at `55fa6b396`); 20 commits have touched the surface since. No medium-or-higher severity
finding was produced; this record captures what was verified on current main, and the low
observations below the fix bar.

## What changed since the last audit

Pending withdrawals became cancellable through one API and screen (#3374, `80772741f`):
`POST /v1/operations/{id}/cancel` now takes back a withdrawal the provider holds, and the
per-provider recovery options left `/withdraw` (ADR 0013's rule that a recovery is never a
withdrawal route). Wallet-broadcast deposits and withdrawals are observed by owner scans and
a discovered-share exit records only after the deposit it spends (#3298, `e9e6aa724`), with
receipts corroborated and held when contradicted. WisdomTree rechecks the fund's pause and
transfer hook before deposit broadcast (HOO-2161, `ba6013534`). Veda solver payouts
reconcile from finalized receipts (`3ebed4a92`); yield attributes proportionally with
reopened positions isolated (`faa577f56`); landed transactions record the network fee each
paid (`80cc884c2`, PRO-2756); customer totals by period gained one read (`7a02b54ca`);
preparation failures classify (`a005c828c`); providers that never report an order are named
(`ba420b245`); APY/TVL anomaly alerts narrowed to shelf strategies (`bdbe8cf1f`); movements
show one short status on every surface (`74c89163b`).

## Verified invariants (re-checked on current main)

- **The new cancel path re-earns every money check.** `POST /v1/operations/:operationId/cancel`
  keeps the full chain (`requireAction("earn.manage") → validate → authorize → idempotency →
  handler`); `authorizeOperation(spend: true)` loads the record inside the caller's
  org/project/environment scope, 404s a wallet outside the caller's readable set and enforces
  `assertCallerWalletInScope`. `cancelHeldWithdrawal` then demands `earn.execute`, the
  server-computed `canCancel`, and a full `authorizeStoredEarnWithdrawal` of the underlying
  position before `prepareEarnWithdrawalCancel`. The request taken back is pinned: by
  `withdrawal_request_id` on the reviewed build, or by
  org+project+environment+position+owner+custody-wallet+creation-signature
  (`reviewedCancelRequestId`, `requirePreparedQueuedStrategyTransaction`), so a refresh can
  only ever cancel the redemption under review. A cancellation records as a new
  `earn.withdraw` operation under its own idempotency key, replayable only by the same
  principal (`findEarnCancelReplay` → actor scope). The provider's escrow is consumed by
  exactly one of pay-out or take-back, and `releasedRequestStatus` marks a request cancelled
  only on a proven matching release, so the paid-out and taken-back outcomes cannot both
  happen.
- **Recoveries never ride the withdrawal planner.** The planner now builds only exits
  (`direct`/`queued`); escrow and current-redemption recovery options were removed from
  `/withdraw` and exist only behind the cancel flow's own authorization. Liquidity and
  provider refusals classify as closed routes; unreadable providers stay retryable.
- **Owner-scan crediting stays bound to SDP-built bytes and on-chain deltas.** A scanned
  transaction matches only when its message equals the stored unsigned build (blockhash
  re-embedded, every signature verified over it — `matchOwnerMessage`), the delivery shows
  the exact share debit or a share credit at or above the prepared floor
  (`verifyOwnerTransactionReceipt`), receipts are finalized and corroborated, an
  inconsistent finalized receipt holds the scan and alerts, and a discovered-share exit
  waits for the earlier open deposit scan on the same owner+vault to record first or scan
  past its slot (`waitsForEarlierDeposit` — no RPC). Amounts for owner withdrawals read the
  live share holding, so an unrecorded deposit cannot be spent twice.
- **Deposit admission is re-checked where money starts.** The WisdomTree fund mint is
  re-verified (initialized, unpaused, decimals, transfer hook) at build and again before
  broadcast (`verifyFundMintAccount`); jurisdiction, sanctions, SBT, TVL exemptions and the
  money-start admission gates are unchanged and server-side.
- **The new reads stay tenant-scoped.** `customer-totals` requires a human session and
  `earn.read`; both aggregation queries bind org+project+environment in every branch,
  including each `UNION ALL` leg and the fee fallbacks. The dashboard proxy allows only
  `from`/`to`, once each. Fee recording is reporting-only, keyed by the attempt's own
  organization, written with a savepoint that never blocks settlement.
- **No exfiltration vectors.** Re-sweep of the Markets surface on current main: no
  `dangerouslySetInnerHTML`, `eval`, `sendBeacon`, `WebSocket`, `postMessage` or
  `document.write`; both `window.open` calls target the fixed Explorer origin with
  `noopener,noreferrer`; every proxy dynamic segment is `encodeURIComponent`-ed and the
  proxies stay allow-list only (`core-proxy.ts` refuses unknown or repeated keys); the
  onboarding and terms links remain schema-validated https at the fetch boundary; no API
  key, token or secret is interpolated into any snippet, log or URL.
- **Fail-closed bias held across the refactor.** Where evidence is incomplete the new code
  stays pending (`settling`, `PendingOwnerReceipt`, `withdrawalNotCancellable`), never
  marks a payout, and only a proven event or an operator runbook advances a terminal state.

## Observations below the fix bar (low / informational)

- `getByAddress` (`earn-vault-withdrawal-requests.repository.ts:1252`) selects an open
  withdrawal request by environment+provider+request_address with no organization/project
  predicate. It has no production caller today (tests only), predates the 12-22 audit, and
  request addresses are provider-derived PDAs unique per vault/owner, so it is latent rather
  than exploitable — but it should be scoped (or deleted) before anyone wires it up.
- Issuer-supplied token logo URLs still render as `<img src>` to any credential-free https
  origin (`token-logo-url.ts`). An attacker-controlled mint's logo could beacon a viewer's
  IP/UA to their infrastructure. No cookies or auth headers ride the request and the default
  referrer policy sends the origin only; consistent with the documented baseline of
  "schema-validated https provider URLs", but a same-origin image proxy would remove it.
- DvP fund/reclaim mint a fresh Idempotency-Key per press (PRO-1993, deliberate): replay
  safety rests on the leg-state refusals (`legAlreadyFunded`, `legFundingInProgress`)
  staying on those routes. Earn routes keep and resend the first intent's key.
- `movementContext`'s unentitled-production path loads the operation row before the module
  gate refuses: the read is scope-bound, so the only effect is confirming an operation's
  existence in the caller's own tenant to a caller the gate rejects. Hygiene only.

## Verification

- `pnpm lint` (exit 0; pre-existing warnings only), `pnpm typecheck` (27/27 tasks), the
  full suite via the host's shared test gate (`sdp-test-gate pnpm test`, 25/25 tasks), and
  `react-doctor --verbose --scope changed --base origin/main --project sdp-web,sdp-docs`
  (no changed source files) run on this tree at `74c89163b`.
- No API-contract change is made by this branch; the only file is this record, so no docs
  surfaces move with it.

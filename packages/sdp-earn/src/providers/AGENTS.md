# Earn provider integration and offering controls

This is the single maintenance guide for adding providers, changing their
strategies, pausing new exposure and restoring an offering. Keep procedures
and propagation timing here; other guides link here instead of copying steps.
Paths below are relative to the repository root. `CLAUDE.md` in this directory
loads this file for Claude; Codex reads `AGENTS.md` directly.

Earn aggregates strategies through one catalogue and one async operation
lifecycle. A strategy can be a vault, lending market or RWA. Treasury and
Embedded Yield use the same core API. Provider integrations add capabilities,
not product-specific HTTP routes.

## Choose the control

- Add a new protocol or issuer integration: follow [Register a provider](#register-a-provider).
- Add or change a vault in an existing integration: change that provider's
  catalogue source or approved deployment registry, not the core routes.
- Show, hide or add one strategy: edit its line in the Earn shelf (`EARN_SHELF`
  in `packages/sdp-types/src/earn-shelf.ts`), the one list that decides
  discovery and new-deposit admission together. Rows off it appear only through
  `includeCatalogueOnly=true`, as `catalogue_only`.
- Hide an entire provider and refuse new deposits: follow
  [Hide and restore an offering](#hide-and-restore-an-offering).
- A stored strategy's `paused` or operator-owned `deprecated` status stops new
  deposits and preserves exits. No strategy-status mutation endpoint exists;
  do not invent one or treat a credential removal as a pause.
- Earn has no per-organization provider entitlement. Stale
  `providerOverrides.earn` values are ignored. Credentials and real cluster
  deployment remain execution prerequisites.

See the [core contract](../../../../docs/architecture/earn-core-api-proposal.md)
before changing execution or recovery. Publication follows Earn's existing
module tags and release-channel rules. Provider registration does not change those rules.

## Catalogue changes

Curators are data in `risk_metadata.curator`. Unknown IDs render through
`earnCuratorLabel`; optional display labels live in `EARN_KNOWN_CURATOR_LABELS`
in `packages/sdp-types/src/earn.ts`. Derive attribution from provider-verified
fields or authorities, never a permissionless strategy name. The same evidence
requirement applies to a strategy's RWA classification.

Closed category values live in `packages/sdp-types/src/earn.ts`, including
source kind, APY type, liquidity term and supported deposit-token symbols.
Their database fields are open text or JSONB, so extending a code union does
not itself need a migration. Extend the provider's `declaredSupport` too.
Deposit mints must resolve through the shared well-known token catalogue.
Discovery filters derive from the shared enums.

Declare participation defaults with the provider descriptor: `requiresKyc`,
`requiresKyb`, `geographicallyRestricted` and `termsUrl`. The API projects these
provider defaults as always-present top-level strategy fields without a resync.
Stored risk metadata does not override these reviewed requirements.

Use `true` for source-confirmed requirements or restrictions, `false` only
for confirmed absence on that route, and `null` for unknown or conditional
cases. Do not infer no KYC from a permissionless transfer or no geographic
restrictions from a keyless API. Terms links must be verified HTTPS provider
or product terms, never a homepage standing in for an unknown agreement.
Open each link signed out: a login-gated app route can load with no terms in
it. Record source provenance (document, revision date, clause) in a comment
beside the declaration when adding or changing one.

This is descriptive metadata, not customer approval or authorization. It does
not add IP geofencing, terms acceptance storage or a withdrawal gate. Provider
terms can be supplemented by product-specific agreements; one URL does not
claim to enumerate all agreements.

What production deposits enforce by country is one table:
`EARN_PROVIDER_JURISDICTION_RULES` (and per-route
`EARN_STRATEGY_JURISDICTION_RULES`) in
`apps/sdp-api/src/routes/earn/handlers/jurisdictions.ts`, evaluated only by
`decideEarnJurisdiction`. A terms review updates that table, its
`sources[].reviewedAt`, and the descriptor's `geographicallyRestricted` and
`termsUrl` in the same change; the descriptor never decides admission. A new
provider's entry is required (the record is exhaustive): a reviewed rule,
`PROVIDER_RUNS_ELIGIBILITY` when its own KYC/KYB decides, or `null`, which
refuses production deposits until reviewed. Precedence is documented once, in
`apps/sdp-api/src/routes/earn/CLAUDE.md`, "Jurisdiction gate".

Deploy the API producer before the dashboard consumer: the shared dashboard
schema requires all four fields and rejects older discovery payloads. Adding
the metadata makes no provider or RPC calls; defaults apply to existing rows
without waiting for a catalogue resync.

`earn_strategies` rows are keyed by provider, provider reference and environment.
The hourly `apps/sdp-api/src/cron/earn-catalogue-sync.ts` calls registered
`listStrategies` clients, validates their declared support and admits rows
through `earn.repository.postgres.ts`. Provider failures are isolated. Do not
seed rows that bypass this validation.

Sync updates catalogue-owned fields. A workflow pause survives delisting and
relisting. Releasing it preserves any delisting or independent stop.
Delisting or pausing stops new deposits, while existing
positions retain their exit metadata. Never delete a strategy referenced by
positions or movements. Deposit admission and withdrawal availability are
separate policies.

## Minimum mainnet deposit TVL

`hasEarnDepositTvl` in `@sdp/types/earn-shelf` requires at least
`EARN_MIN_DEPOSIT_TVL_USD` ($10M) in the latest stored `risk_metadata.tvlUsd`.
The figure must be a JSON number within JavaScript's safe numeric range;
missing, string, negative and otherwise invalid values never establish
eligibility. Devnet test vaults are exempt. The instrument's cluster decides,
so a sandbox mainnet preview still applies the floor.

Two provider lists in `earn-shelf.ts` narrow it on mainnet.
`EARN_TVL_FLOOR_EXEMPT_PROVIDERS` (Plume) waives only the amount: a fresh,
valid, non-negative figure is still required. `EARN_TVL_FIGURE_EXEMPT_PROVIDERS`
(Veda) skips the figure, freshness and floor; shelf membership and every other
deposit check still apply. Removing a provider from either list restores the
full check on the next deploy. Providers on either list also skip the vault
exposure cap's share-of-TVL bound; its absolute ceiling still applies.

The API checks this beside shelf membership, before deposit state checks.
Default discovery filters in SQL before counting and paging; the explicit
catalogue-only view retains rows with deposits disabled. Preparation, submit
and the operation worker read the current strategy row and apply the same
policy before new effects. No strategy status is rewritten. Readable positions,
exits and observation of an already broadcast attempt do not acquire this gate.

Use the existing provider snapshots; do not make a per-request TVL call or
invent USD values from token supply or share price:

| Provider     | Current USD TVL source                                                                                                                                                                                                             | Healthy update cadence                                                                |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Kamino       | Public vault metrics: `tokensAvailableUsd + tokensInvestedUsd`, normalized by `kaminoTvlUsd`.                                                                                                                                      | Five-minute production metrics; hourly catalogue and sandbox mirror.                  |
| Veda         | Veda partner API `dailyData` `tvl_usd` with `VEDA_API_KEY` (mainnet only). Still admitted through `EARN_TVL_FIGURE_EXEMPT_PROVIDERS` until both mainnet rows carry a fresh figure; a later deploy moves it to the floor exemption. | Daily `as_of`, read by the hourly catalogue; figures over three days old are dropped. |
| Hastra       | Hastra proof-of-reserves: PRIME's Solana vault balance converted from wYLDS using its published ratio (`readHastraPrimeMetrics`).                                                                                                  | Five-minute production metrics; hourly catalogue and sandbox mirror.                  |
| WisdomTree   | Issuer-reported AUM from DataSpan NAV with `WISDOMTREE_DATASPAN_API_KEY`.                                                                                                                                                          | Daily market dates, read by the hourly catalogue and sandbox mirror.                  |
| Plume        | The admitted Nest vault's `tvl` from `/vaults/{slug}`.                                                                                                                                                                             | Hourly catalogue and sandbox mirror.                                                  |
| Jupiter Lend | The admitted stablecoin market's `totalAssets`, normalized by its configured decimals.                                                                                                                                             | Five-minute production metrics; hourly catalogue and sandbox mirror.                  |
| Ondo         | The issuer rate API's Solana `tvlUsd.solana`, not the cross-chain total.                                                                                                                                                           | Hourly catalogue and sandbox mirror.                                                  |

WisdomTree's AUM describes the fund across all distribution channels. DataSpan's
NAV and issuer share count corroborate whether the AUM is in
thousands or millions. The catalogue persists the scaled issuer AUM, requires a
market date within seven calendar days to cover weekends and holidays, and skips
the refresh if any configured read fails validation. The Solana mint supply and
the Connect approval state do not supply AUM. The DataSpan key is read-only and
separate from Connect OAuth. One hourly NAV request per tradable fund adds one
sequential HTTP round trip after Connect's products read. The seven-day yield
stays unknown until its response units are verified.

The December 10, 2026 WTGXX response reconciled at zero basis points. Its
reported AUM of `714875.3789` scaled to `$714,875,378.90`. Before adding WTGXX
to the shelf, verify that a credentialed catalogue refresh stores AUM for the
latest market date. The seven-day window applies to incoming NAV, so an older
stored AUM can remain after failed refreshes.
[DataSpan NAV API](https://docs.wisdomtreeconnect.com/dataspan/nav)

A provider outage does not replace a successful figure with zero or a cached
failure. The last successful snapshot stays authoritative until a later
successful snapshot replaces it; this policy does not promise live TVL between
refreshes. Mainnet admission trusts a figure only while it is recent
(`areEarnFiguresFresh`, `apps/sdp-api/src/services/earn/strategy-figure-freshness.ts`):
15 minutes for a row the metrics refresh covers, 2 hours otherwise, measured
from `metrics_observed_at`. An older figure refuses as `stale_tvl`, and
default discovery drops it.

Figures never move backwards. The catalogue sync and the metrics refresh both
write them, each stamped with when its provider read started, and the
repository applies a write only if no stored figure was read later (migration
0278). An older catalogue pass also cannot change a row a newer pass wrote,
delisting included. Every `earn_strategies` write goes through
`earn.repository.postgres.ts`; `earn-strategy-writes.test.ts` fails otherwise. A later qualifying figure restores eligibility without a shelf edit,
provided all other deposit gates still pass. Providers stay independently
subject to the shelf and execution controls above.

The TVL floor adds zero provider requests and zero sequential network round
trips to discovery, admission, catalogue sync, metrics, quotes or builds.

## Register a provider

Keep the provider off the Earn shelf while you collect the provider evidence
below and complete the registrations. Add its strategies only after
[Verification before adding to the shelf](#verification-before-adding-to-the-shelf),
in their own PR.

### Required provider evidence

Record authoritative provider docs or pinned source for the route SDP will
actually offer, including:

- Asset/share mints, decimals, token programs, program authorities and verified
  deployments for each cluster. An HTTP sandbox is not proof of devnet support.
- The complete deposit and withdrawal paths, exact amount/floor semantics,
  fees, rent, liquidity and any intermediate assets the owner can retain.
- Whether source finality means atomic delivery or only opens an order/escrow;
  settlement identifiers, authenticated payout evidence and recovery behavior.
- Signing requirements, third-party signatures, transaction/quote lifetimes,
  and how delayed approvals, timeouts, restarts and ambiguous results recover.
- Provider/integrator credentials and any customer onboarding or wallet
  permissioning. Distinguish partner KYB from the investing customer's rules.
- Verified HTTPS terms and published KYC/KYB/geographic requirements for the
  actual product. Unknown or conditional requirements remain `null`, not false.

Missing evidence leaves the provider hidden. Do not substitute a successful
catalogue read for a verified signing, delivery and exit integration.

### Required registrations

1. Add the ID to `EARN_PROVIDERS` and its entry to `EARN_PROVIDER_DESCRIPTORS`
   in `packages/sdp-types/src/provider-access.ts`. The descriptor states every
   execution policy: deposit style, settlement, slippage floors, deployed
   clusters and participation defaults. The per-policy tables are derived from it.
   Whether SDP offers the provider is the shelf, not a descriptor field.
   Earn has no organization entitlement to configure.
2. Add an SDK-free catalogue client under
   `packages/sdp-earn/src/providers/<id>/client.ts`, its entry in
   `EARN_PROVIDER_CLIENTS` and its package subpath export. Declare the supported
   categories, tokens and real `hostCluster` on every snapshot.
3. Register availability and any provider credentials in the API's shared
   provider definitions. A keyless upstream adds no placeholder secret. A new
   credential must appear in API `env.d.ts`, `scripts/secret-keys.mjs`,
   `turbo.json` and the managed secret projection for both API and cron
   services.
4. Implement the supported [execution capabilities](#execution-capabilities)
   in `packages/sdp-<id>` when SDP executes. Add the API workspace dependency
   and both package-manifest and source COPY entries in
   `apps/sdp-api/Dockerfile`; register the shared execution factory once.
   Catalogue-only integrations use an explicit `null` execution factory.
5. Add the dashboard label to `EARN_PROVIDER_LABELS` in
   `apps/sdp-web/src/app/(session)/dashboard/[projectId]/markets/earn/earn-format.ts`
   and complete all exhaustive provider/cluster registries the compiler flags.
   The strategy's record page (`markets/earn/[strategyId]`) renders every
   provider from its data; add sourced wording to `strategy-details-copy.ts`
   beside `earn-format.ts` only where the neutral copy would be wrong.
6. Update API descriptions, current consumers and authored docs together. Follow
   the owning generators and checks below before a separate shelf change.
   Unsupported allocation programs and portfolio-wallet contracts are outside
   this API. Do not create provider-specific routes or a second operation worker.

Unknown IDs fail closed. Provider HTTP uses `providerFetch` or
`providerFetchJson`, with sanitized errors. Keep chain SDKs in execution
packages, so catalogue cron processes do not load them. Parse every caller
amount with `acceptTokenAmount` (`@sdp/solana/amount`), the one grammar every
execution package shares, and map its refusal reasons to the package's own
`INVALID_AMOUNT` errors.

## Execution capabilities

An executing provider adds a client in `packages/sdp-<id>` implementing the
applicable interfaces in `packages/sdp-earn/src/types.ts`:

- `EarnVaultDirectProvider` builds deposits, reads positions and declares
  `sponsoredPrograms(cluster)`. All three are required by `supportsVaultDirect`.
- `EarnVaultWithdrawProvider` separately builds exits. Deposit support never
  implies withdrawal support.
- Deposit and withdrawal quote capabilities derive required protection floors.
  Builders must report exactly the admitted token identities, amount and floor.
- Queued withdrawal capabilities cover request, observation and cancellation.
  Share escrow is not payout; verified provider or chain observations establish
  delivery. The public `/v1/operations/{id}/cancel` reaches a cancellation
  capability while the operation says `canCancel`; never add another way.
  Delayed settlement remains under the same operation without a separate claim
  endpoint.
- Provider-order settlement, preparation, cancellation and onboarding remain
  distinct capabilities when a strategy needs them. Eligibility is independent
  of authorization to move funds.

Register one factory in `EARN_EXECUTION_FACTORIES` in
`apps/sdp-api/src/services/earn/execution-factories.ts`. Its exhaustive provider
map uses `null` for catalogue-only integrations. Both the API singleton
registry and operation-scoped registry call this factory; neither needs a
second provider entry. Constructors perform no I/O and resolve credentials
only when an operation uses them. Downstream code narrows through capabilities.

Use `EarnVaultOperationRunner` and `EarnProvenRpcResolver` from
`@sdp/earn/types` for the API-owned deadline and verified endpoint. Keep
provider-specific deployment validation and error mapping in the adapter.
Shared execution does not require a separate RWA superclass.

For issuer orders or cross-chain delivery, implement
`EarnProviderSettlementProvider.readProviderSettlement` with the shared
`EarnProviderSettlementInput` and `EarnProviderSettlementCandidate` types.
Return the source-correlated destination transaction, expected token, program
and required account. This is a candidate: the shared API verifier independently
checks finalized delivery to the recorded owner before closing the operation.
A pending or recovery-required response must not invent delivery.
A conflicting identity or finalized amount creates a durable settlement hold;
automatic provider reads stop until the evidence is investigated. Unknown
statuses and inaccessible orders remain pending with structured diagnostics.
If the provider can hide an order from SDP for good, such as another tenant's,
report it as a `not_visible` observation with its HTTP status. Take that status
from the order request alone: a failed login must throw. A 404 more than a day
after source finality makes the order `unreported`, even if an earlier lookup
found it: it stays open, its operation says so, and checks drop from every
minute to hourly. A 403 never does. If a 404 only means the provider hasn't indexed the transaction yet, as on
Plume, return `processing` instead, so an order that is a day old counts as an
overdue delivery.
Registry tests refuse to put a deployed provider-order integration on the shelf without this
observation capability. Keep an unfinished integration off the shelf and undeployed.

A provider using the shared swap port can use `buildSwapLegWithFloor` from
`@sdp/earn/swap-floor` to prove its caller-approved output floor. The adapter
validates quoted and built amounts at the correct token scale, chooses mints
and payer, and maps errors. The helper derives tolerance, checks the built
threshold and retries once at zero tolerance. It never signs or submits.
A normal attempt still uses one quote and one build; a floor retry adds one
build. Keep the core routes and operation worker for every new provider.

The shared deposit builder enables swap funding only for atomic providers
whose plans can be composed. A provider order can only accept its deposit
token through this flow. Before offering a new swap-funded strategy, verify
the composed deposit on a fork with the deployed programs. Force the deposit
instruction to fail after the swap and check that the funding, deposit and
share balances roll back.

Pin program IDs and mints by cluster in `@sdp/types`. Plan-target checks and
`sponsoredPrograms` must derive from the same deployment registry. A missing
deployment remains unavailable; never substitute another cluster's addresses.
Dependencies stay exact-pinned with the lockfile committed.

### Add a withdrawal route

Every withdrawal goes through one rule
([ADR 0013](../../../../docs/decisions/0013-earn-withdrawal-routes.md)): SDP
prepares the first open route in `EARN_WITHDRAWAL_ROUTES`
(`packages/sdp-types/src/earn-withdrawal-routes.ts`), instant before delayed,
and lists the others in `terms.options` for a caller who wants one. A provider
joins a route by implementing its capability. Nothing names a provider.

| Route `id`            | Pays out                            | Implement                                                                                         | Today                                                               |
| --------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `direct`              | In the withdrawal's own transaction | `EarnVaultWithdrawProvider`; add `EarnVaultWithdrawQuoteProvider` to set a floor                  | Kamino, Jupiter Lend, Ondo, Veda's teller, Hastra's opt-in DEX exit |
| `provider_order`      | When the provider settles the order | The same, plus `vaultWithdrawalSettlement: "provider_order"` and `EarnProviderSettlementProvider` | Plume, WisdomTree                                                   |
| `operator_redemption` | When the operator redeems at par    | `EarnVaultParRedemptionProvider`                                                                  | Hastra                                                              |
| `solver_queue`        | When a solver fills the request     | `EarnVaultQueuedWithdrawProvider`                                                                 | Veda                                                                |

For each route the provider offers:

1. Say when it's closed: quote `blockingIssues`, the queue's
   `getWithdrawalOptions`, or a refusal code (`WITHDRAW_REFUSED`,
   `REDEMPTION_REFUSED`, `INVALID_QUEUE_PARAMETERS`, `INVALID_AMOUNT`, or the
   swap port's `SWAP_REFUSED`), in the provider's own words. SDP passes over a closed route, logs
   `sdp_api_earn_withdrawal_route_closed`, and answers a caller who named it
   with that sentence.
2. Throw `VAULT_UNREADABLE`, `REQUEST_UNREADABLE` or `SWAP_UNAVAILABLE` for state
   you couldn't read (503). That stops the walk: an outage never moves anyone
   onto a slower route.
3. Observe a delayed payout, never assume it (see "Signing and async
   execution").
4. Cover your mix of routes in
   `apps/sdp-api/src/services/earn/strategy-queued-operations.service.test.ts`.

A new kind of route (another settlement, or an existing builder in another
mode, such as Plume's unoffered instant redemption) adds one row to
`EARN_WITHDRAWAL_ROUTES`, its branch in `planStrategyWithdrawal`, its dashboard
copy in `messages/en/dashboard-earn.json` (`core.routes`, `core.routeNotes`) and
its row in the docs' routes table
(`apps/sdp-docs/content/docs/earn/withdrawals.mdx`, "Routes by strategy"). A
stored intent's `route` parses as any id, so a revision still serving reads
operations that name the new route; refreshing one prepared on it answers 400
until a revision that implements the route serves.

A route that gives back held assets instead of paying out is a `recovery`: only
cancelling the withdrawal it takes back prepares it. Its row names the exit it
`takesBack` and what it `returns`, and that exit's cancellable status goes in
`EARN_VAULT_WITHDRAWAL_CANCELLABLE_STATUS` (`packages/sdp-types/src/earn.ts`).
Its builder reads the request once and hands it back with the plan, so nothing
reads it twice, and throws `WITHDRAWAL_REQUEST_NOT_FOUND` once the request is
closed, so a cancel that loses to the payout answers 409.

### Add a multi-owner position read

A position list that covers several wallets reads every wallet of one provider
in one call when its client implements
`EarnVaultOwnerBatchProvider.readVaultPositionsForOwners`
(`supportsVaultOwnerBatchRead`). Without it each wallet is read on its own, so
a provider on the shelf implements it.

Build it from `readOwnerHoldings` and `toOwnerPositionsRead`
(`@sdp/earn/owner-batch-read`), whichever RPC client the provider's SDK uses.
The helper owns the request size (100 accounts), the concurrency (four
requests), keeping one holding's accounts in one request, and failing only the
holdings a failed request carried. The provider supplies `isolate` and four steps:

1. Read what every holding of one reference shares (vault state, exchange
   rate, price, config) once per reference, before calling the helper.
2. `derive`: the accounts one holding needs, such as its associated share
   account and any program-derived state, computed without a request. A throw
   fails that holding only.
3. `fetch`: one `getMultipleAccounts`, or the SDK's equivalent, for the
   accounts the helper hands over.
4. `read`: decode those accounts into a position, with amounts in exact base
   units. An account that does not exist is a zero balance, not a failure.

`isolate` is `withOwnRpcReadScope` (`@sdp/rpc/read-context`): under a minimum
slot, a failed request then costs only its own holdings. Wrap a shared read
whose failure the provider catches in it too. The API reads the holdings a
transient failure left unread again on the next endpoint
(`readOwnerPositionsWithFailover`), so an RPC error must keep its HTTP status or
JSON-RPC code in its cause chain.

An SDK that answers its own reads from a per-operation store also passes
`scope`, which wraps each request's `fetch` and `read` steps so one request's
holdings never read another request's answer.

`toOwnerPositionsRead` turns the settled results into `{ snapshots, failures }`
and throws the provider's unreadable error when nothing was read.

The read never lists an owner's token accounts. It counts the associated share
account plus whatever the provider's own read counts outside token accounts
(staked shares, an intermediate holding), and reports the same fields as
`readVaultPositions`. A per-owner provider HTTP call, such as a quote, stays
per owner; only the account reads are batched.

`ownerBatchCoverage` says whether that count is everything `readVaultPositions`
sees. Declare `complete` when the single-owner read also counts only the
associated share account, so an empty answer is final. Declare
`associated_account_only` when the single-owner read lists more token accounts
(Kamino, Ondo): an empty answer is then confirmed by a single-owner read before
it can close a position, and a nonzero answer can be lower than the full holding.
An answer below what SDP recorded shows the balance, withholds earnings and saves
no balance observation.

Check it against the single-owner read on real holders, read-only:

```bash
pnpm --filter @sdp/api verify:earn-owner-batch --cluster mainnet-beta --provider <id>
```

It reads the largest holders of each shelf strategy both ways, compares every
field, and prints each read's request count. The value must be present in both or
neither, and within 0.5% when the shares match; set `JUPITER_SWAP_API_KEY` to read
a swap-quoted value. `--reference` checks a
strategy off the shelf, `--owners a,b` names the wallets, and `--cluster devnet`
checks the sandbox shelf. It exits nonzero on a mismatch, a holder
either read could not answer, a strategy with no holders, or a shelf provider
with no multi-owner read. A
holder reported as `outside-associated-account` (only for a provider that declares
`associated_account_only`) keeps shares in another token account of the share mint; the multi-owner read
leaves those out by design, and the script lists that owner's token accounts to
confirm the two reads differ by exactly that balance. Any other difference is a
`MISMATCH`. Put both request counts in the PR, and pin the
count in a test through a fake transport.

## Signing and async execution

Use the shared operation lifecycle described in the
[Earn route guide](../../../../apps/sdp-api/src/routes/earn/CLAUDE.md#execution-and-async-recovery).
Keep provider-specific signing or broadcast orchestration out of the adapter.

- Builders return reviewable terms and plans, never signatures or submissions.
  The API supports both external owners and connected custody wallets.
- Preserve admitted immutable `providerTransaction` messages, existing protocol
  signatures, payer and blockhash. Do not recompile them to add instructions.
- Use the shared signer/sponsor boundaries and asynchronous custody proposals.
  Persisted identities, exact signed bytes, current authority and worker leases
  remain authoritative across retries and restarts.
- Delayed signing must respect transaction/quote lifetime. Do not silently
  refresh an accepted operation or create another proposal after ambiguity.
- Implement real deposit eligibility independently from metadata when required.
  The core checks it before preparation and broadcast, including after custody
  approval; observation and exits do not acquire a deposit gate.
- Source confirmation, escrow, provider completion and actual payout are
  separate evidence. Keep unknown amounts unknown and correlate finalized
  receipts with the original owner, instrument and source action. Delivery must
  land in a later slot than the finalized source. Invalid finalized receipts
  enter a durable hold only for contradictions visible in finalized chain data.
  Complete token metadata with no owner credit is a contradiction; omitted token
  metadata or balance ownership stays retryable. Mutable provider identity,
  destination and amount reports remain retryable with diagnostics. Health emits
  persistent held counts separately from provider poll and delivery lag, and
  unreported counts separately from delivery lag.
  Settlement uses one destination transaction read while delivery is missing,
  then one additional source-status read once a destination is visible (previously
  one read total). Held rows make no further provider or RPC reads. Quote and
  build request counts are unchanged.

Sponsorship programs must appear in `infra/kora/kora.toml` and the deployed
sdp-infra devnet/mainnet allowlists for the relevant cluster. The local
`vault-sponsorship-allowlist.test.ts` proves declared coverage. Live Kora checks
are conditional and must be reported as run or skipped. Caller-provided fee
payers do not use Kora and need their own signature coverage.

## Rates and RPC cost

Catalogue ingestion admits rows; optional `EarnLiveMetricsProvider` updates
existing figures only. Return complete provider reads rather than letting
partial pagination falsely delist strategies. Unknown APY or observation time
stays unknown; an exchange rate alone is not an APY. Cadences are listed under
[When changes appear](#when-changes-appear).

Follow the [shared RPC budget](../../CLAUDE.md#rpc-budget-hard-rule): reuse
clients, batch independent accounts, share identical authorized reads and avoid
fetching an input twice. Quotes and builds read every value-bearing input live.
State before/after request counts when changing these paths.

## Hide and restore an offering

For an operational pause, use **Back office operations** on `main`. Choose
`pause`, the deployment, the catalogue environment, a strategy ID or provider
ID, and a reason. To resume that scope, supply its latest pause run ID.
Provider pauses cover newly indexed vaults too. Withdrawals remain open.
See the [Earn catalogue runbook](https://github.com/solana-foundation/sdp-infra/blob/main/docs/runbooks/earn-catalogue.md#pause-or-resume-deposits)
for approvals, audit evidence and the stage drill.

To change the product shelf, edit its compiled policy.

1. Change only the provider's entries in `EARN_SHELF`
   (`packages/sdp-types/src/earn-shelf.ts`): removing all of them hides the
   entire provider from discovery and `GET /v1/integrations` and refuses new
   deposits; listing them again offers it. Deleting one line hides one
   strategy. This is compiled policy, not an environment variable or database
   toggle.
2. Deploy the API and cron/operation-worker revisions using normal release
   controls. Fresh API reads and preparation use the new API policy; queued
   deposits recheck it on their next advance in the updated worker. Verify the
   intended revisions are serving before calling the change effective.
3. Verify discovery using the correct project environment and instrument
   cluster, new-deposit refusal when hidden, and the existing holding's read
   and withdrawal paths. Refresh/reload an already open dashboard.

Keep the client, execution factory, deployments, credentials, strategy rows,
positions and provider observers registered. Removing any of those can break
held-position reads, exits or settlement; it is not a way to pause exposure.
Catalogue ingestion and supported metrics refresh continue for hidden providers.
Do not delete held strategies or stop financial reconciliation.
A hidden strategy's APY and TVL anomalies are still logged but no longer alert,
even while customers hold it.

A hide is not an on-chain revocation. Already exposed signed bytes may still
land; retain and reconcile the original attempt. Missing RPC history, a timeout
or a pending cancellation is not proof of nonexecution. Never replace an
uncertain signing proposal or order just because the offering is now hidden.

Putting a provider back on the shelf does not unpause strategies. Check active status, real cluster support,
configuration, live eligibility, exposure limits and the existing launch gates.
Operator pauses remain sticky across syncs. Only sync-owned delist tombstones
can reactivate automatically when their provider lists them again.

Tracked withdrawals and recovery never inherit the shelf, issuer deposit
eligibility or exposure-cap gates. They retain normal
source authorization and provider execution/liquidity requirements. Hiding also
limits discovery of untracked external holdings; do not confuse that catalogue
coverage policy with the retained tracked-position exit path.

## When changes appear

All deployment times below mean the new revision is actually serving, not just
that code was merged. These are healthy-path ingestion intervals, not an SLA.

| Change                                            | First effect                                                                                                                              |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| New provider or newly listed strategy             | First successful catalogue ingestion, normally within about 64 minutes plus processing, followed by applicable offering/admission checks. |
| Hide or restore already indexed provider          | Fresh API request after API rollout; no catalogue sync required.                                                                          |
| Queued deposit after a hide                       | Next worker advance under the updated cron revision; backoff can delay that observation.                                                  |
| Provider participation default                    | Fresh API read after rollout; existing rows need no resync.                                                                               |
| Strategy-specific metadata from provider snapshot | Next successful catalogue ingestion.                                                                                                      |
| Live rate/TVL metrics                             | Five-minute refresh for providers implementing live metrics; otherwise the catalogue cadence. Metrics cannot admit new strategies.        |

`earn-catalogue-sync.ts` checks every five minutes and attempts on worker start,
but `EARN_CATALOGUE_SYNC_SLOT_TTL_SECONDS = 3540` limits ingestion to roughly
hourly per provider. Startup respects each provider's existing Redis slot.
Earn's module gate, provider credentials, RPC access and reliable complete reads
are still required; a provider whose catalogue could not be read gives its slot
back and is retried on the next five-minute check. A failed/partial pass retains
prior rows instead of falsely delisting them.

If changing cadence, review the cron `schedule`, slot TTL and bounded sync
deadline together in `apps/sdp-api/src/cron/earn-catalogue-sync.ts`. The slot
must outlive a permitted sync; changing only the schedule does not change the
effective cadence. Keep the slot/deadline regression tests aligned.

Direct discovery responses permit 30 seconds of private caching. The dashboard
proxy uses `no-store`, but the strategy hook does not poll or refetch on focus:
an open list needs Refresh/reload. A stale list never authorizes a deposit;
preparation and worker admission enforce current server policy.

## Verification before adding to the shelf

- Catalogue tests cover declared support, real clusters, complete pagination,
  unknown values and sanitized failures without network access.
- Registry and availability drift tests cover every provider ID, capability,
  configuration key and deployment entry.
- Builder tests cover token/share identities, canonical amounts, floors,
  sponsorship and both owner-paid and partner-paid signatures where supported.
- Core/worker/repository tests cover authorization, exact-byte replay, revocation,
  uncertain execution, queued settlement, cancellation and tenant isolation.
- Provider refusals map to caller-actionable errors; RPC outages and unavailable
  live state map to sanitized retryable errors; unknown failures stay errors.
- Run affected package tests, API tests, workspace typecheck, lint, value-movement
  checks and migration compatibility checks for schema changes.
- Update OpenAPI descriptions, authored Earn guides, integration examples and
  current clients together. Regenerate OpenAPI, inventories, playground, API
  reference, Postman, AI resources and module map with their owning scripts.
- Prove the relevant provider sandbox deposit, signing, position read,
  withdrawal and actual settlement. State which live flows and signed-in browser
  steps were verified; local tests do not establish those outcomes.

Do not add an integration to the shelf that passes catalogue tests but lacks a
complete, reviewed execution and exit path for its advertised capabilities.

## Focused checks

Run from the repository root. Also run the new provider package's own tests and
typecheck using its real package name, and the required workspace/CI checks.

```bash
pnpm --filter @sdp/earn test
pnpm --filter @sdp/api exec vitest run \
  src/services/earn-provider-registry.test.ts \
  src/services/earn/execution-registry.test.ts \
  src/services/provider-availability.service.test.ts \
  src/services/provider-availability.project.test.ts \
  src/routes/earn/strategy-catalogue.test.ts \
  src/routes/earn/core/operation-flow.test.ts \
  src/cron/earn-catalogue-sync.node.test.ts
pnpm check:module-boundaries
pnpm check:value-movement
```

The Ondo operation-flow regression proves hidden discovery, refusal before
building/signing, and a tracked deprecated position's withdrawal despite
the provider being hidden. The catalogue test proves hidden providers keep
ingesting. Extend these behaviors for changed capabilities; do not replace them
with a test that only asserts the shelf's contents.

# Earn routes

Earn is an aggregation API. Strategies are catalogue items; positions are
holdings; operations coordinate deposits and withdrawals. Treasury and Embedded
Yield consume the same contract. Do not add product-specific routes or restore
program creation, allocation configuration or automation.

## Route contract

`index.ts` mounts five core endpoints, an internal deposit eligibility read,
two dashboard-only customer routes and six WisdomTree onboarding operations:

- `GET /discovery`: the Earn shelf (`EARN_SHELF`, `packages/sdp-types/src/earn-shelf.ts`),
  rates and execution capabilities. `includeCatalogueOnly=true` adds indexed off-shelf rows
  as `catalogue_only`; editing the shelf changes the listing and admission together.
  It answers the project's own cluster. Only a dashboard session may pass
  `cluster` (the Strategies tab's mainnet preview); an API key that sends it gets 400.
- `GET /positions`: selected holdings, discovery and optional complete-scope totals.
- `GET /positions/:positionId` reads one tracked or discovered holding.
- `POST /deposit`: prepare by strategy, source and token amount.
- `POST /withdraw`: prepare by position and explicit quantity.
- `GET /deposit-eligibility`: advisory, uncached eligibility for the selected
  project's custody wallet and strategy. It shares live money-in admission; it
  never prepares or authorizes a transfer. `earn.read`,
  wallet bindings and actor/organization metered quotas apply. Provider
  eligibility stays out of the pinned public OpenAPI contract. Dashboard
  route checks return verified mints in `swapMints` and inconclusive checks in
  `unverifiedSwapMints` so the picker can hold the input until its next read.
- `PUT /customer-reference` and `GET /customer-totals`: dashboard sessions only.
  An API key gets 403 even when it holds the action. Members with `earn.manage`
  use the first to set a permanent owner wallet reference within the project and
  environment. Customer totals checks the session before validating dates, so an
  invalid date still returns 403.
- `/onboarding/wisdomtree`: independent KYC/KYB, documents, corrections and wallet
  registration. Onboarding approval does not authorize a deposit.
- `GET /customers`: dashboard sessions only (an API key gets 403), internal
  document only. Pages the Customers tab's wallets in SQL; see "Positions and
  provider reads".

Shared `/v1/operations` supplies list, detail, submit, refresh and cancellation.
There are no other Earn catalogue, preview, build, submit, movement or program
HTTP wrappers. Only current operation history and async recovery belong in operations.
Protocol-specific builders and ledger repositories remain shared domain code.

Use `operationSuccess` for every operation response. The API ships before web,
so dashboard sessions omit hidden quote fields before idempotency stores the
response. API keys receive the available inline quote. Keep this projection
until every supported proxy strips these fields for older tabs. A stored
dashboard body replays through `operationReplayBody` (`idempotent`'s
`replayBody`), which drops the payout swap's fields for a retry that no longer
advertises `payout-terms`, and a queued payout's `result.movementId` for one that
doesn't advertise `payout-movement`. The observed `result.requestAmount` needs
`request-amount`. The key and its outcome are unchanged. A new
optional operation field gets its own feature: the previous web already sends the
existing ones.

Every route declares an action. Reads use `earn.read`; preparation and execution
use `earn.execute`; cancellation uses `earn.manage`, plus `earn.execute` once a
provider holds the withdrawal, because it then prepares a transaction.

### Public OpenAPI promotion

Earn and shared operations follow the same module release channel as the
runtime. The public contract contains five core endpoints and five operation
routes; provider eligibility, the customer routes and onboarding stay internal.
Keep the explicit public inventory in `openapi/spec.test.ts` aligned with the
router and normal publication rules. Do not add rewrite-specific flags or
preview visibility exceptions.

Update OpenAPI descriptions, authored guides and dashboard clients together.
Regenerate OpenAPI, route actions, served paths, playground, API reference,
Postman, AI resources and module map using their owning generators. Generated
files must not be edited manually. The consumer integration guide lives at
`apps/sdp-docs/content/docs/earn/integration-details.mdx`.

Mainnet listing and deposit admission additionally apply the $10M provider USD
TVL floor through `isStrategyRowOnShelf` and `hasEarnDepositTvl`. Default discovery
filters before pagination; `includeCatalogueOnly=true` retains disqualified rows
with deposits disabled. Devnet is exempt; mainnet previews are not. A figure
older than its refresh bound refuses as `stale_tvl` (`areEarnFiguresFresh`). The provider
maintenance guide owns TVL sources, refresh timing and unavailable figures.

Discovery publishes `requiresKyc`, `requiresKyb`, `geographicallyRestricted`
and `termsUrl` on every strategy. Read reviewed provider defaults at the read
projection; stored risk metadata cannot override them. Missing/conditional requirements
stay `null`, and explicit `false` never becomes unknown. Terms links must use
HTTPS. These fields describe provider requirements, not a participant's live
approval or SDP geofencing. Never use them as signing or withdrawal gates;
provider eligibility and normal authorization remain separate.

Every Earn and operation response carries a curated example
(`openapi/schemas/earn-examples.ts`, `earn-operation-examples.ts`). Without one,
the API reference assembles field examples into a state the API can't return,
such as `closedAt` before `createdAt`. `openapi/earn-examples.test.ts` checks
each curated example against its schema and the business rules.

## Jurisdiction gate

Production money-in refuses a route its provider's terms do not admit for the
organization's declared jurisdiction (`organizations.jurisdiction_country_code`).
Rules live in `handlers/jurisdictions.ts` (one per provider, exhaustive; `null`
means unreviewed and refuses; `PROVIDER_RUNS_ELIGIBILITY` means the provider's
own KYC/KYB decides, as WisdomTree's does, and SDP refuses only sanctioned
countries). `services/earn/jurisdiction-gate.ts` reads the
country, overrides and API exemption fresh at every admission
(`assertVaultDepositAdmissible`, submit, and the worker's
`assertRecordedStrategyDepositAdmitted`), each with the credential acting on
the deposit: the request's caller, or the worker's recorded attempt principal.
Discovery reports the same verdict for its caller as `region_unavailable`,
and publishes every row's lists to every caller as `jurisdictionRules`
(`earnJurisdictionRulesFor`), so an integrator can screen its own customers.
Exits never read it (ADR 0002).
Rules record only what published terms say; a region bar blocks its whole
country; qualified-investor-only countries are admitted (organizations count as
qualified for now); ambiguous names follow the US government's treatment.

Precedence, in `decideEarnJurisdiction` order: a sanctioned country
(`SANCTIONED_JURISDICTIONS`) refuses; a `PROVIDER_RUNS_ELIGIBILITY` provider
admits; an undeclared country refuses; an API key of an organization holding
`earnApiJurisdictionExempt` admits; an organization override naming the
provider or route admits; an unreviewed (`null`) provider refuses; the
provider's and route's `prohibited` lists refuse; otherwise admit. The
participation descriptor's `geographicallyRestricted` only describes terms
and never enters this order.

Operators enable routes per organization in Clerk private metadata. An override
is not tied to a country: each entry is a provider id (every route it fronts)
or `provider:providerReference` (one route), and it admits that route whatever
the organization declared, except a sanctioned or undeclared jurisdiction.
Removing the entry in Clerk retires it.

A vetted business gets `"earnApiJurisdictionExempt": true` under `sdp`
instead: SDP's jurisdiction check stops at the business, so its API keys
deposit whatever it declared, while its dashboard sessions stay gated (route
overrides still open routes there). Sanctioned and undeclared jurisdictions
still refuse. Only a literal `true` grants it; the sync audits each change as
`earn_api_jurisdiction_exemption_changed`, unless the same sync also changes
production access or preview modules: then the entry's event is
`production_entitlement_changed` or `preview_modules_changed`, and the
exemption change is in its `metadata.earnApiJurisdictionExempt`. Search audit
entries by that key, not by event name, to find every grant and revocation.
Discovery's `jurisdictionRules` still lists the route's barred countries for an
exempt caller; its `capabilities.deposit` is the caller's own verdict.
Every grant and revocation is recorded in the internal Earn route override
register (Notion, under SDP Security & Operations, "Runbook: Earn jurisdiction
gate and route overrides"), which also holds the operator procedure. Organization
names stay out of this repository.

```json
{ "sdp": { "earnJurisdictionOverrides": [
  "ondo",
  "kamino:HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E"
] } }
```

## Preparation and authority

`core/prepare.ts` resolves source ownership and the position's authoritative
strategy before idempotency. API clients normally have an SDP API key and use
`source: { ownerAddress }` with any compatible Solana wallet. This path requires
no SDP wallet record or provider connection. Return the unsigned transaction,
then accept its base64 `signedTransaction` through `/submit`. Verify every
required signature against the prepared owner and unchanged message.

`source: { walletId }` is an optional convenience for an existing connected
wallet; it delegates signing to that wallet's configured provider. Sources
contain exactly one identity. Never infer source authority from a provider
reference, replace it during withdrawal, or accept a caller-selected payout
destination.

Follow `validate → authorize → idempotent`. Every mutation requires a key.
Authorization checks resource access, not mutable execution state. Deposit
admission follows replay. A replay cannot skip fresh credential and wallet
binding checks. Wallet bindings come from authentication, not an independent
route read. Past the key's 24 hours a same-key preparation is answered from its
operation row via `replayFromRecord`, before quota, with `projectEarnOperation`'s
view (the row can trail its movement). That includes a `/cancel` that prepared a
second operation. Any other same-key answer goes through `answerFromRecord`.

The operations service checks the configured project deposit limit after
replay and before building an owner-address deposit. Its admission hook
rechecks under the project and mint lock before insertion. Withdrawals bypass
both checks. The activation gate is documented in
[ADR 0004](../../../../../docs/decisions/0004-earn-volume-caps.md).

Preparation records immutable intent and a versioned action, and returns `202`.
It quotes, derives protection floors and simulates without signing, opening a
custody proposal or broadcasting. Token quantities carry a mint and decimal
string; withdrawal quantities explicitly name all, shares, token or intermediate.
Keep live balance/precision/minimum checks in domain services, not only the UI.
Custody preparation and refresh derive `terms.transactionSummary` from the final
message using the build's resolved lookup tables. The review lives beside the
strict terms JSON, bound to the wallet, action and version. Only API keys in
wallet scope receive it. Never include signing bytes or raw instruction data.
Preparation and refresh call `getFeeForMessage` once for the final transaction
unless the custody provider broadcasts it and sets the fees.
The quote identifies its resolved fee payer and excludes account rent. An
unavailable quote leaves the fee unknown.

Each prepared version retains its identity. An accepted attempt and its signed
bytes stay immutable until a definitive outcome is known; it cannot be refreshed.

Swap-funded deposits return one atomic v0 transaction. Retry once with a
compact route if the composition is oversized or Jupiter requires an
intermediate token account. Refuse before signing if the retry cannot compose.
Only providers that deliver the position asset in the deposit transaction
support swap funding. The vault cap checks the exact deposit amount after
sizing the swap, including when a compact route changes the minimum output.
The final route supplies the quoted output and deposit amount in `terms.swap`.
On sponsored swaps, keep the same payer and venue restriction on both
attempts. Check the final simulation's inner programs before persisting a
build. A sponsorship refusal must never change the payer.

A direct withdrawal can name `payoutMint` (a swap-source stablecoin, mainnet
only): the build appends an ExactIn Jupiter leg after the exit, sized to the
exit's quote less 10 base units, with the same compact retry and sponsored-venue
checks as a swap-funded deposit. Around the exit and the swap, Lighthouse
(`payout-balance-check.ts`) snapshots the owner's deposit-token balance inside the
transaction: `CreateIdempotent` makes sure the account exists, `MemoryWrite` copies
its amount into a memory account derived from the rent payer and a random id, and
after the swap `AssertAccountDelta` fails the transaction if the balance fell, then
`MemoryClose` refunds the rent to that payer. A vault that pays under its quote
(Kamino's exit has no on-chain floor) can never pull the owner's own tokens into
the swap, and nothing is read ahead of time, so parallel transactions on the same
account don't matter. The memory account is the rent payer's (the sponsor on
sponsored withdrawals), so Kora must allow its fee payer to create an account.
Lighthouse must be in each Kora config's `allowed_programs` for sponsored
withdrawals. A simulation that fails that check, or runs short inside Jupiter,
refuses as `short_payout`; a shortfall inside the vault stays
`withdrawal_route_unavailable`. Any other route, or a swap that won't compose,
refuses with `payout_swap_unavailable` and its `cause`. The dashboard's failed
outcome for a payout withdrawal that failed on chain suggests retrying in the
deposit token. The
build stores the swap's input; settlement adds it back to the deposit-token
change, so `token_amount_settled` stays the full exit
(migration 0318), and `payout_swap_settled` records what the swap delivered.
Settlement records both or neither, so the repair sweep (which retries rows
with no `token_amount_settled`) also retries an unread swap delivery.
Withdrawals carry no balance check of their own: a run or bad debt must never
stop a holder from exiting, so Lighthouse appears only with a payout swap.
`EARN_PAYOUT_SWAP_ENABLED` (off by default, plus `JUPITER_SWAP_API_KEY`) gates
preparation and `suggestedPayoutMint` (left out on a cluster with no swap
stablecoins, as on devnet, and null for a strategy that can also queue an exit,
whose instant route may close). `suggestPayoutMints` (`core/payout-suggestion.ts`)
answers it for a detail read and for a dashboard list read that passes
`includePayoutSuggestions=true`, reading every page row's last 51 finalized
deposits in one query (`readDepositFundingMintsByPosition`), so the withdraw form
needs no live detail read; API keys can't pass the flag. An older revision
settles a payout swap as a plain withdrawal and records only the remainder, so
turn it on only once every API and worker revision is swap-aware.

The dashboard's deposit eligibility read sizes a sample compact transaction
per requested funding mint. Keep the vault's fallback table on compact
retries even for a single signer. Provider-executed wallets reserve their
provider's extra bytes instead of adding a sponsor. Cache only availability
per vault, mint, sponsorship mode and byte allowance. Never send customer
addresses or balances to Jupiter for this check. Preparation still simulates
the actual deposit. Read all routes' lookup tables in one batch. If a table
is unreadable, leave only the routes that need it uncached for retry.

With the mainnet RPC pool and `JUPITER_SWAP_API_KEY` configured, run
`pnpm --filter @sdp/api verify:earn-swap:routes` to size every shelf pair
without signing. Add `--sponsored` to model sponsorship where supported, and
`--v1` to model a custody wallet whose provider signs v1.
An unavailable check exits nonzero. A route that cannot fit is a valid result.

The picker previously made no route reads. A cache hit still adds none.
Each missing source costs one Jupiter build. All sources share one vault
build and one lookup-table batch. With a warm RPC pool, the mainnet check
used two Solana requests for Jupiter Lend and three for Kamino or Veda.
Veda's first compatibility check raised that to 28 per vault (PRO-2728).

Strategy transactions build v0. A custody wallet whose provider signs v1
(`custodyProviderMaxTransactionVersion`) falls back to v1 only when v0 can't fit:
a plan without lookup tables is sized before any read, and one with tables moves
to v1 after its tables leave the v0 message oversized, keeping the blockhash and
dropping the tables (`compileVaultSimulation`). So a sponsored payout swap on
Jupiter Lend, which compacts to 1,248 bytes at v0, lands as one v1 transaction,
and v0-only providers and owner-address wallets keep the compact retry. That retry
compacts in two steps (`VaultBuildWidth`): first the compact memo and the vault's
fallback table on the same Jupiter route, which costs the caller nothing and asks
Jupiter nothing new, then a narrowed route (`COMPACT_SWAP_ROUTE`), which can price
worse, as the last resort; each step may still move to v1. The
dashboard's funding route check (`sizeVaultPlans`) applies the same rule with the
wallet's version, cached per version. This is
independent of `TRANSACTION_V1_RELEASED`, which still holds every other path at v0.

Every withdrawal binds the full idempotency memo first, then the compact one if
the full one pushes it past 1232 bytes: a sponsored first Veda queue request is
1290 bytes full and 1205 compact. Queued actions (request, recovery, release)
re-bind the same provider plan, so nothing is re-read, and a plan without lookup
tables is sized before any RPC, so the retry costs no round trip. One still too
large refuses before signing with `400` `details.reason: transaction_too_large`
(`withdrawalTooLargeRefusal`).

To verify rollback locally, start a mainnet Surfpool on loopback and run the
proof with Docker available. It uses real Jupiter instructions and a disposable
Postgres database. Every transaction is submitted to the fork.

```bash
surfpool start --rpc-url https://api.mainnet.solana.com --no-deploy --no-tui --no-studio
EARN_SWAP_FORK_RPC_URL=http://127.0.0.1:8899 pnpm --filter @sdp/api verify:earn-swap:surfpool
```

Withdrawals follow ADR 0013. `planStrategyWithdrawal` reads and quotes every
route once; `selectStrategyWithdrawal` is the one routing rule: a route the
caller names (the request's `route`, a refresh's `optionId`, or the route a
refresh keeps) or else the first open exit, instant before delayed. A refusal
passes a route over (logged as `sdp_api_earn_withdrawal_route_closed`); an
unreadable route stops with its 503. A swap Jupiter won't route is a refusal
(`SWAP_REFUSED`); its outage is unreadable. `terms.selectedOptionId` names the
prepared option and `terms.options` lists it first, then the other open exits;
`intent.route` keeps what the request named. A recovery is never among them:
only `/cancel` on the withdrawal it takes back prepares one. `select_option` is
retired: the row parser reads a stored one as `refresh`. A build whose simulation
runs a token account short throws `WithdrawalTokenShortfall` in its balance
words. Preparation answers `details.reason: withdrawal_route_unavailable` with
`route` and `routes` (`earnWithdrawalRouteUnavailableSchema`) only for an
instant exit whose shares it read live (any `amount.kind` but `shares`); any
other shortfall or 400 keeps its error, and there is no build-time fall-through. Refresh takes
the current `actionId` and `version`, plus an advertised `optionId` to switch;
it prepares a new review without authorizing execution. Later refreshes retain
the route and fail if it is unavailable.
Refresh is preparation-only: reject it after any accepted submit in the
operation's history. Pre-submit replacement still requires proof it is safe;
an exposed owner transaction with unknown outcome cannot be refreshed.

## Execution and async recovery

The cron service schedules operation workers and financial reconciliation.

`POST /v1/operations/{operationId}/submit` authorizes and durably queues the exact
reviewed transaction using `actionId`, `version` and required signed bytes. It
never selects a route or prepares another transaction. `nextAction: submit`
asks the caller to authorize the configured wallet's worker signing path.
The worker handles configured signing, provider proposals and broadcast,
including fast signers. No status read performs money work. A provider URL is a
signing instruction, not proof of a signature or settlement.

Use `awaiting_signature` while configured-wallet signing is pending and
`sign_in_provider` when the caller must act there. A provider's own proposal
and approval policy remain custody internals. Do not add an Earn approval
endpoint, status or second submit call to acknowledge provider-side signing.

Use existing signing and sponsorship waists, `CustodyRuntimeTargets#signer`
and `createSponsorshipFeePayment`, with the movement from `MOVEMENTS`. Every
worker reconstructs the original action principal and rechecks its current
credential, action grant, wallet binding and admission before a new effect.
Revocation does not become permission merely because an operation is queued.
Pass `requiredAction: "earn.execute"` at each new sign, proposal, sponsor and
broadcast boundary, including exits. Re-read API-key grants and member role and
project access there. Refusal permits only observation of known bytes and
provider cleanup. Keep the shared admission layer's default exit semantics.

Before deposit broadcast, recheck `EarnDepositEligibilityProvider` against the
stored provider, owner and instrument, including after delayed custody approval.
A refusal durably restricts the attempt to observation and retains
`DEPOSIT_REFUSED`; a provider outage retries without sending. Never run this
check during pending approval polling, withdrawals or settlement observation.

A durable provider account/proposal identity precedes the single create.
Fenced leases prevent takeover from racing a possibly active worker. The lease
is 180 seconds; the action budget is 120 seconds. Reserve time at each external
boundary. An uncertain timeout never permits a second create.

Owner-signed submissions verify every required signature and the complete
prepared message. Deposit acceptance atomically commits exact signed bytes,
execution acceptance and its critical audit intent. Audit failure cannot leave
a sendable deposit. An exit stays queued if its acceptance record is missing.
The minute sweep repairs the record from the original attempt.

Retry an uncertain submission with its exact signed body and original identity.
Blockhash expiry, a timeout or missing RPC history alone does not prove
nonexecution. Exposed owner transactions may have been broadcast independently.
After submit acceptance, only track the outcome. Refresh must return
`409 CONFLICT`, and so must cancellation unless the operation says `canCancel`.
A definite signing rejection or proven nonexecution is
terminal `failed`, with no refresh action. Retrying after that known failure
uses a new deposit/withdrawal request and idempotency key. Unknown outcomes
retain `wait` and the same attempt. Refresh never signs, broadcasts or revokes
prior signed bytes.

Expose `canCancel` from durable operation state and history. It is a state
capability. The public route checks `earn.manage`. Discard a preparation only
before submit and before exposing an owner transaction. Serialize that barrier
against submission and retain it across action versions. After submit, allow a
best-effort cancellation request only for `CUSTODY_ASYNC_CANCELLABLE_STATUSES`
before dispatch or during pending provider approval. Refresh stays unavailable
after submit.

**`/cancel` is the one way to cancel, for every provider.** Once a provider
holds the withdrawal (`resourceRef` names an `earn.withdrawal_request`),
`canCancel` comes from that row: its status is the one its mechanism can be
cancelled from (`EARN_VAULT_WITHDRAWAL_CANCELLABLE_STATUS`) and no cancellation
is under way (`cancelRequestedAt`, set from the moment one is submitted).
`/cancel` then answers `202` with a second operation
(`prepareEarnWithdrawalCancel`), reviewed, signed and tracked like any other; the
withdrawal ends `cancelled` when that one lands. Every refusal is one `409`,
`operation_not_cancellable` (`withdrawalNotCancellable`), a provider's own
included. A provider order has no such row, so `/cancel` refuses it. A new
cancellable mechanism adds its status there, its recovery row to
`EARN_WITHDRAWAL_ROUTES` and its branch in `prepareQueuedStrategyCancel`, never a
route or a flag.

Permission/expiry cleanup remains an internal worker safety mechanism.
Observation-only attempts never regain broadcast authority. Signed bytes such
an attempt never sent end only on proven nonexecution (`unsentVerdict` in
`operation-observation-rpc.ts`): the finalized height is past their last valid
block height and every pool endpoint, floored at that finalized slot, misses
them inside `VERDICT_HISTORY_HORIZON_BLOCKS`. Then the operation is `failed`
`TRANSACTION_EXPIRED`, even after a cancellation request: a terminal `cancelled`
needs an authoritative resource reference, which unsent bytes never have. An
endpoint that cannot answer, or an expiry past the horizon, keeps waiting and
logs. A
synchronous signer's `CUSTODY_POLICY_REFUSED` is a definitive refusal: the
operation ends `failed` with that code, as a rejected proposal does. A sponsor's
`PROVIDER_REJECTED` (including Kora `-32092`) also ends signing without retrying
the refused bytes, for both synchronous custody and signed proposals. It uses
`SIGNING_REJECTED` and fixed non-retry copy, even for simulated program failures,
with `nextAction: null`. Only the sign RPC supplies this verdict: fee-payer
lookup/config reads and Kora `-32032` authentication failures stay recoverable
and retain budget protection. The shared sponsor boundary emits
`sdp_api_sponsorship_refused` without depending on an HTTP route. Only
verified chain/provider observations establish payout; never copy expected
amounts into settled fields. A projection of movement or request evidence
replaces an earlier pass's recovery error; a terminal operation keeps its own.

Provider-order source finality records only the opening leg and leaves the
operation `settling`. `EarnProviderSettlementProvider` supplies a correlated
candidate; the shared verifier requires successful finalized delivery to the
recorded owner, mint and required account. A reported output amount only
cross-checks the observed token delta. Missing orders, hashes or receipts stay
unresolved. Provider refusal or refund status alone cannot establish delivery,
a refund or nonexecution. Mutable issuer contradictions stay retryable and emit
warnings. Finalized chain contradictions create a durable hold: complete token
metadata with no owner credit is a conflict, while omitted token metadata or
owner fields remains unknown. Health counts held movements separately from
provider polling and delivery lag.

An open order's report status is `expected` or `unreported`
(`EARN_PROVIDER_REPORT_STATUSES`), and follows the provider's latest answer. One
`not_visible` 404 more than a day after source finality turns it `unreported`,
even if an earlier lookup found the order, and any other answer turns it back.
While `unreported`, its wait reason says so, its checks drop from
every minute to hourly, and health counts it in `provider_unreported` instead of
delivery lag. The status never decides settlement. Two answers stay `expected`,
and so overdue: a 403, which is SDP's own access failing, and Plume's 404, which
only means Plume hasn't indexed the transaction yet. A failed login or an outage
answers nothing about the order, so the status stays as it was.

## Replacement boundary

Earn is prelaunch. Do not restore removed product endpoints, create historical
operation projections, adopt old builds or add saved-intent upgrade logic.
The current core contract is the only supported flow. Durable recovery applies
to operations created through that contract.

## Positions and provider reads

Positions are project/environment scoped. Registered wallet visibility and
owner-address filtering remain distinct access checks. A withdrawal uses the
position's stored source and strategy even when deposits are paused or the
strategy is delisted. `discover=true` requires one explicit source and supported
integrated catalogue coverage; it does not promise all ecosystem holdings.

`vault-position-hydration.ts` owns batched live reads and empty-position closure.
Do not close a position from an unavailable or insufficiently final read.
Preserve minimum-slot context from `afterMovementIds`; dashboard balances and
positions must both observe that context before replacing their paired snapshot.
Queue escrow and intermediate holdings cannot disappear as zero positions.

The dashboard's `includeCustomerRoutes=true` scopes Customers to owner
deposit routes. A tracked position needs a matching preparation or a deposit
in its ledger. A withdrawal-only import stays in ordinary position reads.
The summary also includes funded watches. Each new preparation watches that
wallet and instrument, even if unsigned. The cluster cron uses finalized
balances to update `earn_customer_routes`. A wallet can replace the blockhash.
Close a pending watch only on a finalized zero from a check started at least
24 hours after the latest preparation. Retry failed checks.
A funded watch ends on a finalized exit or handoff to a tracked position.
The dashboard reads amounts live. A tracked holding wins over a watch.
`observe-earn-owner-transactions` scans unsponsored owner deposits and
instant withdrawals that land within 24 hours of preparation. Start the last
history pass only after the finalized bank has passed the deadline. Share that
bank read in the batch and use its slot as the history read's minimum context.
Pin and complete the receipt against the exposed signing action. Read it with
`corroborateFinalizedReceipts`, so two independent providers must agree on it.
An RPC memo selects a candidate. Verify signatures over the prepared
message with the landed blockhash. Require finalized share delivery for a
deposit, or both the expected share debit and the owner's actual payout for a
withdrawal. A receipt whose present token metadata or Kamino instructions
disprove that delivery (or a credit under the floor) moves the scan to
`held`: it is never read again, keeps its candidate and the holding's earnings
withheld, and logs `sdp_api_earn_owner_transaction_held` once. Omitted metadata
stays retryable, as does a contradiction with no landing time yet.
The ledger writer consumes the build in the same transaction as
the observation-only attempt and operation completion. Never enqueue or
broadcast a receipt.
Scans run in due order, not chain order. A withdrawal from discovered shares
(no `position_id`) records only once each earlier open deposit scan on its
owner and vault has recorded its deposit or searched through the withdrawal's
slot (`owner_scan_until_slot`, 0329). A submitted deposit is no longer scanned,
so it holds the withdrawal until the worker records or fails it. Recorded
first, the withdrawal would import the holding with an unknown cost basis that
the deposit never restores. An abandoned deposit holds it only until the
next full pass. Waiting makes no receipt RPC and logs `wait_seconds` on
`sdp_api_earn_owner_withdrawal_waiting`. After two hours, the operations
queue reports the wait to the existing Earn processing delay alert.
A catalogue mismatch leaves only the original instrument unavailable.

A wallet's status and which wallets belong to a strategy in a view have one
SQL definition (`earn-customer-page.repository.ts`), read paged by
`GET /customers` and unpaged for the summary's `customerTotals`. A live read
never changes either. `GET /customers` decides each wallet's status in one statement
(`listEarnCustomerPage`): `active` while it has an open holding (a position
`listWalletPositions` returns with `customerDepositRoutesOnly`, or an active
watch no such position claims) or a pending ledger on a tracked history
position (`pendingLedgerPositionsSql`, the facts `aggregatePositionLedgers`
sums); `closed` while it is only in `listCustomerHistory`. Reuse the exported
SQL fragments; never copy a predicate. Wallets sort by their newest holding,
open or exited, then address, and `total` counts the same filtered set.
Pages continue from a cursor holding the last wallet's place in that order,
never an offset: reading a page closes the holdings it finds empty, which
shortens the list before the next page. The place keeps PostgreSQL's
microseconds, since a watch's time has them and a rounded one skips or repeats
a wallet. Each wallet's `strategies` come from the view's membership too, so a
watch that read empty still names its strategy. The strategy filter
matches what puts a wallet in the view: an open holding or a pending record
for `active`, any record for `closed` and `all`, through the same builder that
counts `customerTotals`' strategies. Only the page's open
holdings are read live, through `hydrateEarnPositionRows` as the summary reads
them; membership never depends on that read. A holding the read proves empty
is left out, one it could not read stays without values, and a closed page or
a wallet with no open holding makes no RPC call.
With `includeCustomerRoutes`, the summary's `customerTotals`
(`earnCustomerTotals`) takes each view's wallets, wallet count and strategies
(wallet count, label and token mint) from `listEarnCustomerMembership`, read
after the live reads and before `listCustomerHistory`, so a position the read
just closed counts as closed and every member wallet's history rows are there.
A history record whose wallet is not in that membership (it appeared between
the two statements) belongs to no view in that read. Deposits,
earnings and `parIntermediatePositionCount` sum the member wallets' history and
counted live holdings, with no extra RPC call; `customerHistory` still needs
`includeOwnerAddresses`. A watch names its strategy as a tracked holding
does: the vault's saved title when one is active (`earnVaultTitleJoinSql`),
then the stored build label, then the vault address.

Summary totals cover the whole selected scope, not just a position page.
Unavailable values remain absent; a partial total cannot appear complete.
Customer drill-down requires explicit owner/position flags. Discovered holdings
have unknown acquisition time and cost basis. A live balance is not earned yield.
A withdrawal through a selector that names a tracked holding resolves to it,
as position detail does, and keeps its cost basis. With `afterMovementIds`,
detail also resolves to that holding once it has closed, so a full exit reads
back as closed. An imported holding stays visible and active without a
successful movement, so a failed first exit never hides it.

Read `aggregatePositionLedgers` once after all live reads. Replay deposits,
payouts and request reservations in time order. `costBasis` and `earned` cover
the current SDP deposit period. Only `attribution.lifetimeEarned` carries prior
realized gains across a full exit. Sum attributed values per physical holding
before grouping by deposit token. Full wallet totals and withdrawal limits
still include external units. Free intermediates have a separate inventory.

Record sparse balance changes only for settled holdings.
Sum `count` on `sdp_api_earn_external_positions_detected` for first verified
external discoveries. Deduplicate by organization, environment and physical
holding across list and detail reads. Never log wallet identifiers.

When custody and address claims share a balance, record the combined change
on one visible claim so the next summary can replay it. For a filtered list
or detail read, include settled, open siblings in that comparison only.
Never project their principal onto the visible claim. A sibling exit
alone cannot make that balance exclusive. Check the combined history for
unpriced outflows and matching ownership before replaying one claim. A
receipt pre-balance can prove an outflow even without a prior read.
Lock all claims on the holding in position ID order before saving a change
or closing at zero. Check each claim for overlapping or newer observations
in a fresh snapshot after locking. Both hydration and settlement close a
tracked row only with a versioned zero. The close saves
that zero in the same transaction if hydration skipped it. If a write
fails or loses a race, keep the row visible for the next list or detail read.
After an exit with no pre-balance, save the first matching balance too. An
unexplained surplus at that point could have preceded or followed the exit,
so withhold it until the timing is known.
A verified receipt can supply the pre-balance for single-account providers.
Order queue payouts and cancellations by the closing transaction's slot.
A standalone release returns the intermediate only for the redemption whose
creation signature it proves. Reusing the address proves no payout or return.
When only escrow links two deposits, withhold the period estimate if the
receipts cannot establish which landed first, the deposit or the payout.
A prepared owner build blocks balance inference until its scan resolves. A
matched receipt, unknown basis, missing payout, settling movement or open
queue withholds earnings. A change during or within `LIVE_READ_LEDGER_MARGIN_MS`
of a read withholds valuation. A provider order's hold and report status count
as changes; polling doesn't. Never treat an unpriced outflow as a loss or a
positive balance change as profit. Balance observations cannot detect offsetting
moves between reads. This is proportional attribution, not transaction history.

`GET /customer-totals` sums what customers deposited and withdrew, and the
network fees behind it, over whole UTC days. It reads the database only (0 RPC
calls, pinned by its test) and apart from the positions summary, so new dates
never re-read a balance. It values a movement with the ledger's own SQL over the
positions Customers lists, so an open period equals the lifetime figures. A
movement counts on its settlement day. Recorded fees use the block time.
Quoted and unknown fees use the day SDP observed the outcome. `coverage`
counts what the sums leave out or can't confirm. Never fold a gap into a zero.
SDP keeps no balance history, so do not add earnings for a period.

Apply `packages/sdp-earn/CLAUDE.md`'s RPC budget: batch independent inputs, share
identical concurrent work only within exact authorized scope, cache static facts
without caching failures, and do not fetch an account twice. Fresh reads after
movement confirmation cannot join work begun before their freshness boundary.
State before/after request counts when changing read or quote behavior.

Operation recovery claims from the `(environment, next_check_at, id)` partial
index with four competing consumers per environment. PostgreSQL commit hints,
startup/reconnect scans and a two-second fallback wake the same consumers;
notifications contain no authority. Lease only work ready to start.
Error-free execution work rechecks every two seconds for the first two minutes
after acceptance. Older pending work backs off from 15 to 300 seconds, capped
at 60 seconds for `sign_in_provider`; status progress resets it to 15 seconds.
Observe existing movement/request ledgers before resolving transaction builds.
Within a 25 ms observation window, share a lazy RPC client and observations
only for the exact organization, project, environment and recorded principal.
Four concurrent same-authority status requests become one batch; two
custody-proposal height reads become one. Batch at most 256 signatures, evict finished status batches
and failed heights, and never treat absence or a cached failure as nonexecution.
An unsent-bytes proof shares one finalized height read per window and scope.
Past expiry, each proof reads floored status once per pool endpoint.

Direct movement and queued-action signatures share bounded status batches in
the fast observer. The minute recovery sweep reads one unleased snapshot and
shares its status, conditional finalized height and expired-absence proof reads
across the batch. A vault movement whose blockhash expired records its first
finalized miss; a later miss fails it only when every pool endpoint, floored at
the sweep's finalized slot, misses it with at least two distinct endpoints
answering (`unsentVerdictsAtFinalized`, one read per endpoint for the batch).
A single answering endpoint, a status on any endpoint, or an endpoint that
cannot answer leaves it pending. It
then acquires the same fenced claims four rows at a time.
Evidence stays within that invocation and must match the fresh row's exact
signed transaction; changed state or absence markers invalidate negative
evidence. Never add signing, rebroadcast or expiry inference to the fast lane:
it only feeds observations through the existing financial reducers. Keep queued
escrow distinct from payout and unknown amounts unknown.
The observer may skip optional holding closure; a detail read that closes an
empty holding must return its persisted closure in that same response.

Cancelling a queued request proves only the escrow it names, from the live
request the provider's cancel build reads and hands back: two RPC requests per
review or refresh with a warm pool, where reading it separately took four. Never
scan other requests, persist that evidence or accept it from a caller; every
later preparation or refresh reads fresh provider state. At submission, lock
the withdrawal request and recheck cancellation before accepting a second
review. Migration 0338 checks for open requests without an operation before
removing recovery by position. If it fails, keep the previous API serving
until the request settles or its original operation can be verified and restored.
Route reads degrade independently, but when no route survives, an unreadable
provider or an unusable swap quote (`SWAP_UNAVAILABLE`) answers `503`, never
the no-route `400`. Reads of a recorded
obligation (expired escrow, pending release) fail closed through
`rethrowVaultProviderFailure`.
Returning shares is `settlementOutcome: recovered` on the cancellation, never a
delivered payout. A cancellation keeps the position's source grants.

Cancelling a Hastra redemption prepares `release_current_redemption` for the
request its operation names. Refreshing that review only rebuilds it for the same
redemption: once that one is closed the refresh is refused, whatever the address
holds by then. Bind consent to the live amount, creation time and authenticated
creation signature. Recheck before signing or broadcasting.
The provider instruction targets the reusable address, so an external broadcast
can still release a replacement. Its canonical
operation-only operator-cancel build has no historical request ID, and its
consumed attempt and PDA reservation fence competing SDP actions while pending.
Complete only from its own finalized cancellation signature and provider
proof, not a missing account or an unrelated closure. Acceptance freezes
financial reconciliation of earlier matching Hastra requests until definitive
no-effect failure; finalized release keeps that freeze permanently. A release
that never lands is such a failure: once finalized height passes its last valid
block height SDP never resends it. A second finalized miss at least 30
seconds after the first hands it to the shared `unsentVerdict` proof, and only
every endpoint's floored history missing it, with at least two distinct
endpoints answering, fails it `TRANSACTION_EXPIRED`. A single endpoint leaves
it pending; two pooled misses can come from a lagging or pruned backend. An observation-only
release is adopted for the same proof. Match the organization, project, environment,
position, owner, custody source, provider, PDA and mints. Causal row ordering is local bookkeeping, never onchain cycle
proof. Leave the financial request row unchanged. The request the release
closed, matched by the last authenticated creation before the finalized
cancellation, ends its operation `cancelled` with no
settled amount. Any earlier one it covers ends `REDEMPTION_SUPERSEDED` with a
null outcome too, which stops tracking without proving nonexecution or
permitting an automatic retry. Covered requests and actions leave background
polling. Close the current request and
revoke only Hastra's burn delegation if still present; preserve unrelated
delegates. Guarantee no unlocked
amount. Completion is `settlementOutcome: recovered` with `settledAmount: null`,
with no PRIME return, USDC payout or payout movement.
Keep the existing exact-byte signing and post-submit refresh barriers.

While a redemption is closed with an unknown outcome, the operation returns
`withdrawalRequest.status: closed_or_unknown` with both dates null. The dashboard
withholds the total until history proves the outcome.

Manual recovery of a finalized release with unreadable events requires an
authenticated operator and a second reviewer for the exact request. The
command alerts on-call before writing and verifies the finalized receipt.
Both identities, evidence, completion and cooldown commit together under a
fresh worker claim. See `docs/ops/earn-redemption-release-recovery.md`.
The normal worker verifies provider events automatically. After manual recovery,
match the amount in the finalized cancellation receipt to the creation it
closed. If it differs from the quote, always read that creation's receipt.


Atomic swap-funded builds run one compute probe and one final simulation per
successful attempt. They share one blockhash and at most one lookup-table
batch. With tables this reduces simulation RPCs from six to four, and without
tables from four to three. A compact retry builds a new route with fresh reads.

## Storage and checks

`earn_movements` and `earn_positions` remain financial authority. Operations
coordinate execution; provider withdrawal requests own their obligations.
`operation_attempt_network_fees` keeps what each landed attempt paid the
network, for reporting only. Settlement writes it from the receipt it already
read; the repositories guide lists what it misses.
Canonical wallet transaction tables store new builds and enforce tenant RLS.
Old build tables remain unused by the replacement, with no copying or dual
writes. Strategy references retain synchronized aliases where current ledger
writers still use them. The schema-only companion removes the five unused
legacy tables after this rewrite is serving, including retired provider-wallet
positions and movements. Current wallet holdings and async recovery remain.
HTTP compatibility routes are not required.

Run core routes, operations repository/recovery/worker and affected provider
service tests. Keep explicit regression coverage for exact-byte retries,
revocation, ambiguous outcomes, cancellation/submission races, tenant isolation, minimum
slot/finality, unknown amounts and route removal. Also run action inventories,
production exit policy, typecheck, Biome and generated-artifact drift checks.
Provider sandbox and signed-in browser outcomes require separate live evidence.

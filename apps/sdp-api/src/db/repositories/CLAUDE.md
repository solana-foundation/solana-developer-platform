# Repositories — rules that bind every writer here

This directory holds the SQL. The invariants that constrain it are documented
next to the routes that consume it, which means they are easy to miss from
here — this file exists to point at the ones that will break money movement if
you don't know them.

## SQL text

`replacePositionalPlaceholders` (`../client.ts`) skips quoted strings but not
`--` comments. An apostrophe in a SQL comment opens a phantom string, so every
`?` after it stays unbound (`syntax error at or near "THEN"`). Keep apostrophes
out of SQL comments.

Every tenant table forces RLS, so a predicate becomes an index condition only
when each function in it is leakproof. Plain column comparisons are; jsonb
operators (`->>`, `@>`, jsonb `=`) are not, so an index on a jsonb expression
never narrows an API read, and filtering on one visits every row the plain
columns leave. Reach rows through plain columns instead: `list`'s `movementId`
goes movement, attempt, operation, each by key. `EXPLAIN` a new plan as the
runtime role (the test database's), never as a superuser, which skips RLS.

Use `timestamptz` for new columns that represent instants. For existing mixed
timestamp text, use `sdp_parse_timestamp` to compare instants and check the
resulting query plan as the runtime role. Preserve original audit ledger
strings used for hashing. See the shared
[timestamp rules](../../../../../docs/contributing/code-standards.md#timestamps).

## Earn: one movement ledger

`earn_movements` is the single authoritative record of every Earn money
movement — both directions, both execution models — and `earn_positions` is the
single holdings table behind it (PRO-1705). `earn-movements.repository.ts` owns
initiated movements and holdings. `earn-vault-withdrawal-requests.repository.ts`
also writes observed async payouts, atomically with request fulfillment.
The mechanism-split predecessors
(`earn_program_withdrawals`, `earn_vault_movements`, `earn_vault_positions`) no
longer have writers, and their code is retired.

`operations.repository.ts` coordinates asynchronous Earn execution through
`operations` and `operation_attempts` (0236); it does not replace the movement
ledger or provider withdrawal obligations. Every access includes organization,
project and environment. Immutable intent/source/principal and versioned actions
bind each attempt to its reviewed transaction. Recovery uses a fenced lease;
signed bytes, proposal bindings and dispatch identity cannot be replaced after
an uncertain effect. Cancellation intent is sticky, and an observation-only
attempt can never regain broadcast authority.
`claimNextRecovery` skips locked rows and leases only due work ready to start.
Commit notifications carry only the environment; submission wakes recovery
after releasing its lease in the same transaction.

`earn-observation-claims.ts` coordinates fast observation and minute recovery
with scoped, token-fenced leases. Financial writes stay in the domain
repositories. `claimUnsettledVaultMovements` and `claimUnsettledActions` only
rotate candidate cursors. Recovery reads unleased candidates in bulk, then
leases four fresh rows immediately before reduction; never reserve the full
RPC batch. Fast scan tokens fence scheduling writes without a processing lease. Only a
positive signature status can acquire the fast lane's ten-second processing
lease. A shared status-read failure keeps every row scheduled after five seconds.
Individual projection failures retry after five seconds within two minutes;
older projection failures clear the fast hint and remain with minute recovery.
Scheduling writes must not change public `updated_at`.
Fast scans exclude NULL due hints: retire obsolete hints in bounded
pages without changing financial status, and leave legacy or parked NULL hints
to minute recovery.

`earn_customer_routes` stores only which wallet and instrument to observe for
Customers. Register a watch in the operation write after admission, never on a
raw build or a replay. Balance reads cannot create a position or movement.
Independent deposit scans follow each prepared operation, including earlier
builds on the same watch. Only a verified finalized receipt consumes a build.
Pin a matching signature before reading its receipt so retries survive missing
history pages. A finalized receipt that contradicts its build ends the scan as
`held`, never claimed again; it stays pinned, and
`pendingOwnerTransactionPositionsSql` keeps withholding the holding's earnings.
Neither the cursor nor the lease wakes an execution worker.
A full pass advances `owner_scan_until_slot` (0329) to the newest slot it
searched. Use the signature saved with that slot (0342) as the next pass's
exclusive bound. An older worker can advance either signature alone. Ignore
a saved head slot if its signature no longer matches the pass in progress.
`waitsForEarlierDeposit` holds back a withdrawal from discovered shares until
each earlier deposit scan searches through its slot. Once an attempt has
`execution_requested_at`, the worker must record or fail the deposit first,
even while the operation still says `prepared`.

A Customers wallet's status and its strategies in each view are decided once,
in `earn-customer-page.repository.ts`: the status CTE chain, the view predicate
and the view's strategy membership are builders that `listEarnCustomerPage`
and `listEarnCustomerMembership` share. Never restate them in another query or
in JavaScript; `EARN_CUSTOMER_VIEW_STATUSES` (`@sdp/types/earn-core`) is the only view-to-status mapping.

Submit queues only the exact reviewed transaction. Refresh checks the current
action ID/version before preparing terms. A prepared withdrawal names its
route in `terms.selectedOptionId` and lists that option first in
`terms.options`; a cancellation lists only itself. Readers find the reviewed
route
through `preparedWithdrawalOption` (`terms.selectedOptionId` when a row has it,
else an older row's only option), and SQL that checks a reviewed route mirrors
it. Later refreshes preserve that route or fail if it is unavailable. No
separate selection column or preparation-only submission is needed.

Swap review terms and provider quote details live in `operations.swap_terms`
and `operations.quote_details` alongside the strict `terms` JSON for rollback
compatibility. Project them into the public terms only when their action ID
matches the current action. For `operations.transaction_summary`, match
the action ID, version and source wallet. An older revision can replace
the action without touching this column.

Refresh and `cancelPreparation` are preparation-only. Both serialize against
submit acceptance and permanently refuse after any accepted submit in the
operation's history. Cancelling a withdrawal its provider holds is a second
operation and never reopens the first. A definitive signing refusal or proven
nonexecution makes
the operation terminal `failed`; retrying needs a new request/key. An uncertain
outcome cannot authorize a replacement or another operation.

`canCancel` derives from durable operation state and every prior attempt, then
from the request row once a provider holds the withdrawal. An exposed owner
transaction with an unknown outcome keeps it false. Route permissions remain
separate.
Provider cleanup for permission loss or expiry does not reopen this capability.

`createOrReplay` locks the configured project's deposit allowance by scope
and input mint. Under the lock, it returns an idempotent replay or runs the
service's admission hook before inserting a new operation. Use insert
statement time to start the rolling window after any lock wait.

Deposit acceptance commits verified owner-signed bytes, `audit_intent_id`
and `execution_requested_at` together (0236). No audit admission means no queued
deposit. Exits retain their durable execution request if auditing is unavailable.
Neither acceptance nor an operation status proves settlement.

New shared references use `strategy_id` and `strategy_reference`.
Migration 0238 synchronizes `strategy_reference` with `vault_address` on
positions, movements and direct builds while previous revisions serve traffic;
keep the alias until deployment drain. A discovered holding receives unknown
cost basis (0238), never a synthetic deposit or earnings; a selector that names
a holding SDP already tracks keeps that holding's cost basis. `cost_basis_known
= false` marks an imported holding: visibility needs no movement for it, and a
failed movement never deactivates it. Current operations
use the same movement ledger and provider obligations; do not create a second
financial ledger or adopt old prelaunch actions. The schema-only companion
removes unused legacy storage after the rewrite is serving.

Things that will bite:
- **Legal source states come from `EARN_MOVEMENT_TRANSITIONS` (`@sdp/types`),
  never from the caller.** Terminal regression is unrepresentable rather than
  merely refused. The guard is applied as a compare-and-swap in the same
  statement as the write, so a concurrent writer that already advanced a row
  makes the loser match zero rows instead of overwriting it. A transition from an
  illegal state returns NULL — the same answer a lost race gives.
- **The matrix agrees with migration 0062's CHECK constraints, not merely with
  itself.** There is no `confirmed → failed`: the schema ties `confirmed_at` and
  `shares_out` to the commitment states, so recording it could only succeed by
  erasing an observation SDP made. Do not add a transition without checking the
  constraint it would have to violate.
- **Kamino settlement uses receipts, never requested maxima** (0121).
  `advanceVaultMovement` leaves deposit amounts unknown until a finalized
  receipt is supplied; `recordKaminoDepositReceipt` repairs missing receipts
  once, scoped by organization and movement. Earnings must withhold `earned`
  while a finalized deposit has no observed amount. Exposure may conservatively
  count the requested maximum until then. Migration 0121 is additive: legacy
  projections remain in storage for rollback compatibility, but mapped reads
  and earnings ignore them without `deposit_receipt_observed_at`. Repair claims
  prioritize rows with no recorded reconciliation attempt, then rotate retries
  by oldest attempt with 15-minute spacing; missing receipts remain retryable.
  Fixed-input atomic deposits use the same claim to repair missing shares
  from finalized receipts (0316), including async custody and older rows.
  Only the provider-order reconciler can establish a later delivery.
  0122 builds the repair index CONCURRENTLY (non-transactional) because
  `earn_movements` is live; keep its ORDER BY and the index expression aligned.
- **Earnings read the ledger by position, never by project or owner.**
  `aggregatePositionLedgers` keys on position IDs the route already
  authorized. Custody rows carry no owner address and can carry a null or
  sibling project stamp, so either filter drops deposits, and a dropped
  deposit reads as yield.
- **A period values a movement the way the lifetime ledger does.**
  `SETTLED_MOVEMENT_SQL` serves both `aggregatePositionLedgers` and
  `sumCustomerSettlements` (`earn-customer-totals.repository.ts`), and a test
  holds an open period equal to the lifetime figures. That query reads each
  position's movements through `CROSS JOIN LATERAL`: row security hides row
  counts from the planner, and a plain join compared every position with every
  movement. `sumCustomerNetworkFees` lists each kind of landed transaction by
  hand, so a new kind joins its `landed` list or its missing fee goes uncounted.
  Keep the receipt and quote lookups keyed by attempt ID. Under tenant row
  security, PostgreSQL can otherwise rescan every fee or action per deposit.
  Without a fee row, a failure needs `TRANSACTION_FAILED` from a receipt.
  Movements and queued actions store it in `failure_code`. A redemption release
  uses the matching operation's error and `updated_at` for its current action.
- **Kamino creation claims never authorize rent refunds.** The position's
  `share_ata_rent_funder` is cleared by new Kamino writes; historical claims are
  ignored by the builder. Other providers retain the legacy projection. Kamino
  share ATAs retain rent for an explicit owner-authorized close, including
  newly created accounts that could have been pre-funded.
- **Every movement needs a holding, and a missing one must never fail a money
  write.** Resolve or open the holding before writing the movement, in the same
  transaction that records the verified signed intent.
- **Amounts carry a `denomination`** (`usd`, the token mint, or the SHARE mint
  on a vault withdrawal, whose exact intent-time quantity is shares). A par
  fulfillment whose request burned no shares (it redeemed held intermediate)
  is denominated in the intermediate mint; `fulfilledQueueQuantity` decides for
  both the writer and the read projection. No read may sum across rows
  without grouping by denomination.
- **A direct vault withdrawal is one signed movement.** The movement owns the requested
  shares, actor, idempotency key, signature, signed bytes and blockhash window.
  It is recorded before broadcast and reconciled through the same outbox path
  as a vault deposit.
- **An async payout is unique by durable request, not transaction signature.**
  Migration 0119 adds `withdrawal_request_id` to observed payout rows; a solver
  transaction may fulfill several requests. `fulfilledQueueReference` names each
  by the signature that opened it, and refuses a paid one without it: a wallet's
  Hastra redemptions all reuse one request address. Initiated movements retain
  their signature uniqueness. Apply the migration before deploying the writer
  and retain it on rollback. Migration 0123 clears `request_id` on new or
  updated observed payouts, including writes from the previous API revision, so
  they cannot reserve an initiated command's key. Initiated movements still
  require a caller key and keep the existing unique indexes. Historical settled
  rows and amounts are not rewritten; see ADR 0005 for rollout and recovery
  rules.
- **Provider reads cannot reopen an active cancellation.** Normal request
  advancement to an eligible state excludes active cancel actions. Only atomic
  action-failure recovery may reopen it. A failed create cannot discard a
  request once its nonce, creation timestamp or durable provider observation
  establishes existence. `/cancel` starts one only from
  `EARN_VAULT_WITHDRAWAL_CANCELLABLE_STATUS`.
- **Expired owner-signed builds remain recovery records.** Cleanup releases their
  reservations, retaining the unsigned message, tenant, owner and terms. A
  late submit verifies the signed message before consuming the build, and only
  finalized execution can reclaim a released transient lease. Occupied leases
  remain authoritative across tenants.
- **Absent creates need separate evidence.** Migration 0212's
  `absent_creation_observed_at` excludes older status-only observations.
  Requested and submitted creates need two complete observations at least
  30 seconds apart. Action failure, request failure and occupied-lease release
  commit atomically, and provider-proven requests cannot fail by absence.
  `provider_state_observed` stays true after an observed open account closes.
  Null legacy history remains protected unless its row is still creating.
  Migration 0212's status trigger captures the previous image's observations
  too; do not replace it with a flag only the new service writes.
- **A Hastra release proves absence the same way.** 0240's
  `release_absence_observed_at` records the first finalized miss after the
  release's blockhash expires, once. A miss at least 30 seconds later fails the
  release `TRANSACTION_EXPIRED` only when every RPC endpoint, read at a
  finalized slot past the expiry, also misses it (`unsentVerdict`), with at least
  two distinct endpoints answering. One endpoint leaves it pending; a pooled
  null can come from a lagging or pruned backend. After acceptance, the release
  immutability trigger lets only that write-once marker and finality change.
- **Finalized releases end tracking, not financial history.** The exact
  creation immediately before a cancellation is recorded once in
  `earn_redemption_release_proofs`. The reviewed creation alone proves nothing.
  The sweep checks earlier releases and repairs only proven superseded failures.
  The finalized release ends the operation it cancelled as `cancelled`, and
  any earlier one it covers with `REDEMPTION_SUPERSEDED`; neither claims a
  payout. Their rows keep an open status, so a read asking whether a request is
  still open must also exclude released ones
  (`CURRENT_REDEMPTION_RELEASED_AT_SQL` for balances and earnings, the covers
  predicate for closure). Covered requests and actions leave
  sweep queues, and cannot regain address occupancy after another release
  fails. Their original financial rows retain the previous status and evidence
  so a rolling previous revision can still read them.
- **Retained par intermediate excludes redeemed or reserved amounts.**
  Reconciliation adds intermediate from cancelled share-sourced requests and
  subtracts fulfilled or open zero-share requests for the same position and mint,
  in lifecycle order, flooring the balance at zero after each debit. An older
  redemption cannot consume backing created by a later cancellation. Cancelling
  held intermediate proves the balance is at least the released amount, even
  without prior SDP history; repeated cancellations never add the same tokens.
  Open and unknown requests reserve their amounts separately, never a second time
  through retained backing.
- **A missing network fee is unknown, never zero.**
  `operation_attempt_network_fees` (0328) holds what a landed transaction paid
  the network and who paid it: one row per attempt, first write wins, and only
  when the receipt's fee payer is the one the attempt's own build names. A null
  `landed_at` means no read had the block time yet, and only a later read fills
  it. `recordNetworkFee` (`../../services/earn/network-fees.ts`) writes it from
  the receipt settlement already read. A new path that reads one of our receipts
  passes it there, repairs, provider settlement and operator recovery included,
  and never reads one for the fee. Call it before settlement commits, so a
  crash in between reads the receipt again. A path that never reads it twice,
  like the owner scan, calls `recordNetworkFeeWithin` in the settling
  transaction instead. It is reporting only: a failed write logs
  `sdp_api_earn_network_fee_write_failed`, settlement carries on, and nothing
  that moves money reads the table. Known gaps: anything that landed before
  0328 and was not read again, a date only Kamino's deposit repair could fill,
  an owner's own broadcast or a custody execution that failed on chain, a
  custody execution another account paid for, and a queued cancel proven by its
  closing event instead of its receipt.
- **Ids are heterogeneous by design.** History keeps the ids the projection
  preserved, so nothing may parse an id for its kind — read `execution_model`.
- **`getUnsettledVaultMovementStats` duplicates `claimUnsettledVaultMovements`'
  predicate by copy, and only a test binds them** (PRO-1863). The stats read
  feeds the backlog and movement-age alerts, so a predicate that drifts from
  the claim reports a backlog the sweep is not actually working through. The
  binding test seeds one row in every reachable status and asserts the stats
  count equals the claimed id SET, not a literal, so the two fail together;
  it lives in `../../services/jobs/reconcile-earn-vault-movements.test.ts`
  ("reports exactly the rows the next claim would take"). Change one predicate
  and you must change both. Both take the sweep's `environment` (HOO-2148), so
  pass the same one to both.
- **Earn's sweep queries select one environment** (HOO-2148). The vault
  movement, queued withdrawal and operation crons run once per environment,
  so every claim, repair, backlog count and cleanup they call takes
  `environment` and filters Earn's own `environment` column (joining
  `projects` waits on `project_id NOT NULL`, HOO-2177). A row in the other
  environment is neither returned, counted nor touched; each query has a
  cross-environment test ("environment scope" describes). A new sweep query
  takes `environment` too.
- **A vault row's signer is a column pair, not a new model** (PRO-1722,
  migration 0070): exactly one of `custody_wallet_id` (SDP signs) and
  `owner_address` (a wallet SDP holds no key for signs) is set, on
  positions and movements alike. Keyed wallet submits consume a row
  of `earn_wallet_transactions`, locked FIRST and consumable at most
  once, inside the same transaction that inserts the movement. One durable
  build can therefore never ledger twice; that consume is written HERE, with
  the single ledger writer, not in the built-transactions repository.

The full rule set is in [`../../routes/earn/CLAUDE.md`](../../routes/earn/CLAUDE.md).
Architecture and the migration inventory are in
[`packages/sdp-earn/README.md`](../../../../../packages/sdp-earn/README.md);
invariants are in ADR 0002 (`docs/decisions/0002-earn-provider-pluggability.md`).

## Payment requests: unresolved signatures stay in the late watch

The payment-request scan keeps `signature_scan_cursor` behind an unreadable
candidate while `signature_scan_progress` tracks newer signatures already
checked. `signature_scan_cycle_had_retry` survives verification-budget and
pagination pauses. A full pass resets progress so unreadable signatures get
another chance. An expired request can close after one hour, but it retains
`signature_scan_stuck_signature`. The late-payment watch must continue checking
such closed requests past its normal seven-day window so a recovered chain read
can still settle them. Migration 0190 indexes that exception; migration 0191
adds scan progress. Do not move the safe cursor past an unreadable candidate or
drop the late-watch exception without another recovery path. A found payment
does not advance the scan before settlement; the paid transition clears the
stuck marker in the same transaction that records the inbound transfer.

## Ramps: one transition table

`RAMP_TRANSFER_TRANSITIONS` (`@sdp/types`) names each legal ramp transfer
status change, with its source statuses, target and ramp types (HOO-2033).
- **Sources come from the table, never the caller.**
  `PaymentsRepository.transitionRampTransfer` applies the named entry as a
  compare-and-swap on status and type, so an illegal source matches zero rows,
  the same answer a lost race gives. The settlement core treats stale or lost
  transitions as `ignored`; a settled event that lost to cancellation is
  re-read and refused as `settled_after_cancel`.
- **No terminal status is a source except `expired`**, which a provider
  observation revives.
- **Every ramp status write goes through it** (HOO-2087): settlement, cancel,
  MoonPay quote fill and failure, MoonPay failed-buy recovery, and the off-ramp
  deposit claim, outcome and release, plus chain-verified delivery and the
  status sweep's abandoned-checkout expiry (`checkout_abandoned`).
  `updateTransfer` with a `status` matches no ramp row. The deposit claim adds
  its deposit-instruction preconditions to the same compare-and-swap inside
  the repository, and a landed deposit moves to `settling`, never `confirmed`
  (`OFFRAMP_DEPOSIT_OUTCOME_TRANSITIONS`). A deposit that fails before SDP
  records signed bytes is released (`offramp_deposit_released`, back to
  `awaiting_payment`) only while the row holds no signed bytes, signature or
  submission start, and the release clears the claim's idempotency key. The
  inventory is in
  `../../services/payments/ramp-transfer-transitions.test.ts`; it counts
  guarded writes per file, so a new call fails it even in a listed file.
- **Add a transition to the table, not a source set to a call site.** Mirror
  what the writer allows today, and let `transitionRampTransfer` read it.
- **Provider `settled` only enters `settling`.** The cluster-scoped delivery
  verifier alone takes `delivery_verified` to `completed`. It compares the
  provider observation and row signature in the same guarded write. Quoted
  values stay fixed; provider amounts and addresses live in `provider_data`.
  Every new provider follows `docs/contributing/ramp-provider-safety.md`.
- **A delivery the chain contradicts is held, not retried.** When a finalized
  transaction (or the provider's own report) disproves the settlement, the
  verifier writes `provider_data.deliveryMismatch` once, guarded on the
  settlement it judged, and the row leaves `listRampTransfersToVerify`. The
  next provider event clears it (`deliveryMismatch: null`). A finalized
  transaction never changes, so re-reading it each minute only spends RPC.
  A transaction the RPC can't find is only missing evidence
  (`RAMP_DELIVERY_RETRYABLE_MISMATCH_REASONS`): it is held for review but
  stays in the queue, and the delivery that later lands clears the hold.
- **Audited steps commit with their audit row.** A quote, a cancel, a settled,
  failed or expired event and a verified delivery write through
  `auditedRampWrite` (`AuditService.logWithin`) or, without a request,
  `withRampSettlementTransaction` and `auditedRampWriteSystem`
  (`logSystemWithin`); a ledger failure rolls the transition back. The ledger
  cannot join an open transaction (a transactional client refuses its session
  lock), so it owns the transaction: MoonPay's observation runs inside it.

## Earn recovery health

`earn-recovery-health.repository.ts` reads one snapshot per minute over active
queues and unresolved valuations. It never claims, writes, reads RPC or treats
a provider wait as chain backlog. Match observation eligibility with
`EARN_OBSERVATION_PREDICATES`; finalized current releases exclude their old
queued obligations. Keep the missing-valuation predicate aligned with
`idx_earn_valuation_health` so history growth cannot turn health into a full
ledger scan. A failed query must not publish healthy zeros. Provider settlement
holds leave the provider poll/delivery queues and appear in `provider_hold` with
a persistent `held_count`. A malformed present hold throws; it never reads as
an absent hold or authorizes automatic settlement. An open provider order's
report status lives in `provider_data.providerReport`, from
`EARN_PROVIDER_REPORT_STATUSES` (`@sdp/types/earn-provider-orders`); none
recorded means `expected`. Read it through `EARN_PROVIDER_REPORT_STATUS_SQL`.
The claim, the health rows and the guarded writes share
`EARN_OPEN_PROVIDER_ORDER_SQL`, so they agree on which orders are open.
`provider_delivery` counts `expected` orders and `provider_unreported` counts
`unreported` ones; both stay in `provider_poll`. That row and the claim, which
takes the most overdue order first, share `EARN_PROVIDER_ORDER_DUE_AT_SQL`, so an
hourly check never reads as late.

The `operations` queue includes pinned withdrawals waiting on earlier deposits.
Their deadline is two hours after `owner_scan_waiting_since` (0340). Keep the
predicate aligned with the partial index in 0341. A new scan lease never
restarts the timer.

## Ramps: status pull queue

The `sweep-ramp-transfer-statuses` cron recovers missed webhooks (HOO-2040).
- **One claim per row.** `claimRampTransferForStatusPull` selects and stamps
  `provider_status_last_polled_at` in one statement (`FOR UPDATE SKIP
  LOCKED`), so overlapping sweeps never ask about the same row. It leaves
  `updated_at` alone: that column is the abandonment clock.
- **Its own queue.** The verifier rotates `finalization_last_polled_at`;
  neither queue stamps the other's column. Open rows drain before expired
  ones, and a settling row whose evidence the verifier already holds is never
  claimed.
- **Expiry loses to a fresh write.** `checkout_abandoned` passes
  `expectedUpdatedAt`, so a webhook that lands while the pull is in flight
  wins.

## Ramps: webhook environment boundary

The verified webhook endpoint supplies the environment for settlement. Stripe
matches the globally unique provider reference. MoonPay first locks the
transfer named by `externalTransactionId`, checks its direction and project
environment, then claims the transaction id and applies settlement in one
transaction. Its first claim also checks the environment inside the UPDATE
(HOO-2039). `provider_observed_at` orders MoonPay events only within the
bound transaction id; equal or older observations are ignored. A failed buy
releases its reference only when neither the row nor the incoming event reports
payment activity. It records the id in `moonpay_failed_transactions`; archived
tombstones still block later claims. Claims and failed-ID writes serialize on
the transaction id; a reference already bound to another transfer is refused.
Competing ids, conflicting terminal state, unsafe failures, cross-environment
events, and settlement after cancellation are `refused`. Production parks them
for review; sandbox discards them.
A failed MoonPay sale with no claimed deposit moves to `failed` and withdraws
`cryptoDeposit` in the same guarded transition, but retains its reference and
returns `refused` for review. A sale whose deposit was already claimed stays
`processing` for reconciliation, but holds the failure in
`provider_data.providerFailure` and withdraws `cryptoDeposit` (audited), so a
send that then fails before signing fails the sale instead of releasing it.
If the failed event reports a deposit hash, the row moves to `settling`, holds
the reported hash in `provider_data` and its reference, leaves any SDP-signed
deposit signature untouched, and withdraws the instruction for review.

## Ramps: retired provider ids

A removed ramp provider's id moves from `RAMP_PROVIDERS` to
`RETIRED_RAMP_PROVIDERS` (`@sdp/types/provider-access`) and is never reused.
- **Reads parse, writes stay live.** `mapTransferRow`, the provider-account row
  schema and the `ramp_webhook_events` row parse `provider` against
  `PERSISTED_RAMP_PROVIDERS`, so a retired provider's rows still read; an id
  this deployment does not know throws instead of being cast. Write inputs keep
  `RampProviderId`, so nothing creates a row for a retired provider.
- **Dispatch goes through `resolveRampProviderClient`** (`@sdp/payments/ramps`):
  a retired or unknown id answers 503 `PROVIDER_NOT_CONFIGURED`. Retired rows
  list as stored, without enrichment; actions on them answer 503.
- **Replay only claims rows it can parse.** The claim, park and re-arm
  statements filter on `PERSISTED_RAMP_PROVIDERS`, so an unknown provider's row
  waits for the deployment that knows it. A retired provider's row parks, not
  terminally, for want of a processor.
- **Retiring a provider:** move the id, delete its code, leave its migrations
  and SQL predicates alone. The fixtures in
  `../../routes/payments.retired-ramp-providers.test.ts` run over every
  retired id.
- **Retire its managed keys after the code.** Dropping the id drops its names
  from `MANAGED_RAMP_KEY_NAMES`, so the drift test fails until `env.d.ts`,
  `scripts/secret-keys.mjs`, `turbo.json` and `.env.local.example` lose them.
  sdp-infra and Doppler drop them only once that deploy is live
  (`docs/contributing/ramp-provider-safety.md`, "Managed keys").
- **Delete its `.ramp-support/<id>.currency.json`, then run
  `ramp-support:generate` only** (not `currencies:discover`, which needs
  Doppler and re-pulls live provider snapshots). Fiat currencies only it
  offered leave `RAMP_FIAT_CURRENCIES`, so request validation narrows with it.
- **Re-key tests that used it as the stand-in provider** (release-channel
  and integration gates) to a live provider that runs the same
  pair in the regenerated support table. Tests that pick "a currency provider X
  doesn't list" from `RAMP_FIAT_CURRENCIES` can run out of candidates.
- **Drain check only once real money has moved.** Ramp traffic so far ran on
  devnet and provider sandboxes (as of 2026-10-13), so removals need no count.
  After a provider has carried real-money transfers, merge its removal only
  once an operator count shows none open in stage and prod: a merge to main
  deploys to prod in the same run.
- **Discovery refuses a shrink.** `currencies:discover` fails without writing
  when a provider's fresh snapshot drops a committed crypto or over a tenth of
  a direction's corridors; a live read retries once first. MoonPay lists a
  crypto only while `supportsTestMode` is true, and turned it off for
  `pyusd_sol` on 2026-10-15 (live mode kept it). Accept a confirmed drop with
  `DOPPLER_PROJECT=solana-developer-platform DOPPLER_CONFIG=dev pnpm --filter
  @sdp/api currencies:discover <provider> --allow-shrink`, then
  `ramp-support:generate`. Never build on `automation/ramp-support-refresh`:
  the job force-pushes it and opens its PR as the release app, minting that
  token only after install and discovery.

## Pending proposal recovery (PRO-2435 D4)

`custody-proposals.repository.ts` owns proposal state and scheduling.
`claimDue` is system-only: it clears existing invalidations before external I/O
and reserves ordinary sweep capacity behind priority revocations. Later flags
survive the claim. Viewer throttling never advances the worker clock.

The pure reducer in `@sdp/types/custody-proposals` owns legal transitions. `custody-proposal-lifecycle.ts` owns the shared versioned write. For transfers,
`custody-proposal-ledger.ts` commits it with the payment projection, audit and
intent closure. Sign-only requests use `FireblocksProposalsRepository`, have no
payment, and end at `signed`; a signature observed after refusal is withheld without
a money-moved alert. Their deadline, movement and request ID are recorded before the
provider POST. Operator cancellation retains the existing route-level audit.
The temporary signing bridge locks legacy before canonical, ingests old-writer facts
through the reducer and projects new writes atomically. Never recover or broadcast
signatures from this bridge. Legacy rows have explicit provenance and no invented
movement; remove the bridge after older revisions drain, then drop its table in a
migrations-only PR. Its version CAS rejects stale observations. Lifecycle writes
lock the payment before its proposal; immutable provider IDs and signatures are
rechecked after that lock because older revisions do not bump proposal versions.

Refusal is sticky, cancellation intent precedes provider I/O, and cancellation
acknowledgment remains nonterminal. Completed proposals stay in the independent
critical-alert outbox until emission is acknowledged. Delivery can repeat after
a crash. Audit failure rolls back every associated state/projection write.

The rolling bridge adopts older revisions' pending payments and advances only
previously unsent proposals from their submission facts. Legacy payment JSON and
its submission guard remain compatibility projections until those revisions
drain; remove them only in a later contract migration. Principal identity stays
on the payment and is restored only by the dedicated registered worker.

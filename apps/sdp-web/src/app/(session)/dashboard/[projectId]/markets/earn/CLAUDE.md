# Earn dashboard

Earn is one page, `markets/earn` (`page.tsx`, gated by `layout.tsx`), whose
header tabs switch by `?tab=`. `EARN_TABS` in `src/lib/earn-routes.ts` lists
them and `earnTabHref` links to one; no other route serves a tab, and a `?tab=`
naming none of them (a stale `?tab=cash`) opens Strategies. Each strategy also
has a record page (see Strategy record). Strategies and Activity are views of
one holdings workspace (`EarnHoldingsWorkspace`),
kept mounted across them so an open review and its reads survive a switch.
Customers shows external-wallet holdings. Embed (`?tab=integration`) uses
this project's shelf and the same OpenAPI-generated request examples as the
Embedded Yield guide. Link the guide only when the release channel publishes
Earn. The key notice checks for an active project key with Earn Execute access.
The server renders the requested tab. The holdings
workspace starts its RPC-backed reads on Strategies and Activity.
The Strategies summary totals balances in supported stablecoins. The
deposit section's From lists Create a wallet to custody managers, and Import
wallets from Fireblocks only where that connection page opens: the record page
passes its own gate (`custodyConnectionPageOpens`, `src/lib`) as
`canImportFireblocks`; the Earn page opens no deposit and reads none.
A link to a sibling tab is a `DashboardTabLink`, which switches in place like
the header strip. Every tab shares the core Earn API. New money uses
`/v1/earn/discovery`, `/positions`, `/deposit`, `/withdraw`, then the shared
`/v1/operations` lifecycle. Do not add product-specific write flows or restore
program creation and allocation configuration.

## Customers tab

Customers refreshes one project-scoped position summary from the tab row's read
stamp, and `earn-customers-data.ts` derives the readings and both lists from it.
A row's holding is its USD stablecoins as one dollar amount, then each other
token's own ("$24,180.00, 12.00 USDY"). A row in one strategy draws its token's
mark, so its amount follows `earnRowAmount`, and holding nothing is zero of that
token. An empty wallet reads $0.00. Wallet holdings and Breakdown count the
dollars alone, by one rule (`dollarTotal`), Held saying behind its (i) that
other currencies are left out. A strategy in another currency gets no slice and
states its amount. Only an unread dollar position withholds Held, and then
Breakdown draws no ring, since a share of what was read is a share of a short
total: every strategy states its amount. Rows sort largest first, unread last:
by the dollar part, then by what they hold in other currencies, and a wallet
lists its strategies by its own holding in each the same way. By wallet groups
`totalsByStrategy[].positions` by `ownerAddress`; its strategy filter keeps a
wallet that holds the strategy at all. Unread positions still count, and a total
that includes one reads Could not read, never a short sum. An open strategy
lists its five largest wallets: Show all filters By wallet to it, and Open the
strategy links to its record.

Deposits, withdrawals and fees (`customer-totals.tsx`) is the one block with a
read of its own (`useEarnCustomerTotals`, database only), keyed by its days, so
new dates never re-read positions; the read stamp refreshes both. Its period is
`?from=` and `?to=` (`customer-totals-period.ts`): a preset by name (`from=90d`,
`from=all`, neither param for the last 30 days) or UTC days. The dates change
nothing outside the block, and the wallet status filter changes nothing in it.
It turns off `keepPreviousData`, so one period's figures never stand in for
another's, and its rows and note keep their height while a period loads or
fails. A quoted fee is labelled and never added to a recorded one, and the note
counts what the sums leave out. It shows no earnings for a period: SDP keeps no
balance history. Before a project has a customer it shows only once a network
fee was charged (`CustomerTotalsWithoutCustomers`), because a first deposit that
fails on chain still pays one. A failed refresh keeps the last all-time result
for this decision. Without a result, show the error through retries.

## Strategies tab

`holdings-workspace-content.tsx` draws the readings, Needs action, Active
positions, Available strategies and No longer offered. Value holdings by the
positions' mints: a strategy's deposit options only choose its mark, so a
holding in another token names it under the dollars (see Amounts). Wait for the
shelf and feed before listing any balance. Keep preview strategies visible while
the project's holdings load. Show the balance skeleton in Your position until
the first read settles. SDP reads no rate for wYLDS, so while a position holds
some est. APY has no figure and its (i) says why (`HoldingsApy`).

The project's own shelf
(`holdingsShelfScope`) decides what counts: an open position in a strategy it no
longer lists is withdraw only, listed under No longer offered and left out of In
strategies, est. APY, est. earnings and the overview's held rows
(`offShelfPositionIds`, `onShelfPositions`). Until that shelf reads, nothing
leaves it, and Active positions keeps its loading rows so an off-shelf holding
never shows there first. The supported stablecoin total uses the same funding mints
as the deposit picker for the project's own shelf. A strategy takes its
deposit mint and can accept funding swaps on mainnet if deposits settle
atomically. The total appears after discovery.

A position shows the word of its newest active movement in the shared feed
(`earnInFlightMovementByPosition`), else Active. Until the feed has answered
once, nothing says what a withdrawal has taken out, so the status and the
balance read Could not read, and Try again (`EarnRetryButton`) in the title row
of Active positions reads what failed. Withdraw stays. A feed that fails later
keeps its last words. Only an amount its provider has yet to pay (`pendingExit`)
goes under the word. During a withdrawal the action reads Withdraw more. If the
user can cancel, the row shows only Cancel. The strategy record offers the other
actions (see Pending withdrawals).

SDP names a deposit's position only once it lands, so a queued or unsigned
top-up finds its row by wallet and strategy (`earnTopUpPosition`). Every
Available strategies and Active positions row links to its strategy's record
(`EarnStrategyRecordRow`: the strategy cell's link covers the row, and controls
in other cells sit above it with `EARN_ROW_CONTROL`); No longer offered rows
stay plain, since no shelf lists their strategy. A row's Deposit, Withdraw,
Redeem or Cancel links to the record with `?deposit=1`, `?withdraw=<position
id>`, `?redeem=<position id>` or `?cancel=<operation id>` (`EARN_ACTION_PARAMS`,
`earnStrategyHref`), which opens that section there, and hovering or focusing it
loads the section's code. A No longer offered row has no record, so its verbs
open their section under the table (`HoldingsExitSection`). Available strategies
(`holdings-strategies.tsx`) works out each row once
(`holdings-strategy-list.ts`). Filter (Holding, Asset class, Provider), the sort
select and search only narrow and reorder those rows in the same table, 25 a
page, the project's own shelf above a Sandbox mainnet preview whatever the sort.
A filter offers only choices some row has, and Holding only while every row can
say.

## Activity tab

Activity is `?tab=movements`: the slug, files and message keys keep `movements`,
and a row is still a movement. `earn-movements.tsx` lists every movement newest
first, 25 a page. It shows the movement, amount, status, wallet and when it was
created, in UTC as its header says, so everyone reads the same time off the list.
Amount is a table amount (`earnMovementAmount`, see Amounts), and Recent activity
on the Markets overview states the same one. The row's mark draws the token of
that amount (`movementTokenAmount`), except that until a payout swap pays it
shows the token leaving, so the estimate names the one it pays. A withdrawal
under way shows what its provider is set to pay, marked Estimate
(`pendingExitQuote`: the amount observed on its request, else the route's
quote), or Set when paid over what was requested where the provider quotes none.
Once payment is no longer possible or the outcome is uncertain
(`requestPastWaiting`), Amount shows the original request marked Requested. SDP
records no price from the time of a movement, so never value one at today's.
Only verified deliveries carry a sign. A swap shows the amount deposited
without implying a wallet debit in that token. An open deposit shows its
input. A completed movement without a verified amount shows a dash, which a
screen reader hears as Amount unavailable.

Every surface says where a movement stands in the same word: Activity,
Strategies, the strategy record, Customers, the review and the toasts
(`earnMovementStatus`, from the operation's status, route, cancellation and
provider request state). A list shows the word alone, under Amount on a phone:
never add a second line, a title or a popover to it. The review adds at most one
line under the word (`earnStatusNote`): when a withdrawal is payable, what an
expired one needs, what a cancellation returns, or why it ended. The rows below
never repeat it. A movement that failed on chain (`failedOnChain`) stores the
program's own error, an instruction's index and a code, so every surface says
Rejected on chain and never that message. It still paid the network fee, so copy
about the money says no funds moved, never that nothing did.

A failed movement, a customer's included, opens `EarnMovementReviewDialog`, the
one place that says why. So do a cancelled one that carries an error (SDP can
refuse it after its owner signed) and custody work under way. While a withdrawal
is being cancelled the dialog shows the cancellation, so the user can approve
it. Any other recorded movement opens its transaction page, and one SDP recorded
nothing for opens its strategy (`earnRowTarget`). The dialog's code loads once
Activity is idle (`preloadEarnReviewWhenIdle`), so it opens with no loading
dialog first.

Filter (Direction is `kind`, Status the word, Strategy, Wallet) narrows the one
list (`earn-movement-list.ts`). Never add a search over the rows loaded: it
misses every older movement. The feed answers no filter and an in-flight word
whole, since it holds every active operation. Any other filter reads its history
from `GET /v1/operations`, narrowed on the server and a page at a time on Load
more (`useEarnMovementHistory`). In Organization, a strategy or wallet also walks
its active ids (`useEarnActiveMovementIds`) once, then only when the feed names
active work no walk has seen, so a completion reads nothing and its row stays
listed. Neither read polls, so the list stays one batched poll, and the feed and
these reads never write each other's caches: SWR drops a read in flight when its
key is mutated. Customers and All, which the feed does not list, read their
newest page again on return and on focus. The feed keeps the last 100 operations
it watched end (`ended`), which Activity lists, so a movement that ends past the
feed's newest page keeps its row and final word under a filter. The read stamp
re-reads the filtered reads (`isEarnFilteredMovementKey`) and turns the list back
to its first page (the feed's `refreshes`, `usePagedList`'s `restart`). Load more
keeps each filter's pages in a cache key of their own (`movementOlderPages`), so
Back restores them, and they belong to the read they follow, so a refresh clears
a failed page, drops one still loading, and holds Load more until the newest
page is read.
A row's word is the feed's projection, never the stored status a read matched. A
withdrawal names no strategy or wallet until SDP records its movement, so a row
the API listed under one belongs to it (`matchesEarnMovementQuery`).

The URL holds the Filter and the page (`earnActivityParams` writes them,
`readEarnActivityParams` parses them back with one zod schema), so Back from the
strategy, wallet or customer a row links to (`DashboardIdentity`) lands on the
same rows. A field that does not parse reads as absent, and a strategy or wallet
the Filter does not offer leaves the URL. Until the shelf or the wallets that say
so are read, Activity lists and requests nothing, so a restored filter never
shows as if it were off.

Wallet (`earn-activity-wallets.ts`) sends a custody wallet's id as `walletId`
and a customer's address as `ownerAddress`. The API refuses either in a scope
that lists no such wallet, so a scope change drops the Filter. It offers the
custody wallets (the API returns no inactive one, nor its movements) and, in
Customers and All, the customers rows have named so far, by ID once a row
carries it. No read lists every customer, so the cache keeps those named
(`useEarnActivityOwners`) for a return to the tab, and any other is found by
pasting its address. One address can be a custody wallet's and a customer's at
once, so a custody wallet goes by its id and an address always names a customer
(`earnActivityWallet`). Test for one with `isAddress`, as the API does: it
answers 400 to an address cut short, on every retry. The list finds a custody
wallet by its address, so All offers a pasted one as a customer's only once the
wallets are read (`pastedActivityWallet`). In Organization any other address says
to switch to All.

`earn-activity-requests.unit.test.tsx` mounts the tab over the real feed, reads
and review dialog with only the transport mocked, and pins every request it
makes: a change to any of them updates those counts.

## Pending withdrawals

A delayed withdrawal is pending from the moment its provider holds it until it
pays (`isPendingExit`, `earn-movement-status.ts`), whichever provider that is.
Every surface follows the same four rules (`earn-pending-exit.ts`), and none
checks a provider:

- **It still counts.** The shares left the wallet and nothing is paid, so its
  quoted payout joins the position as `pendingExit`. The amount requested
  stays on the review. An unresolved closure withholds the total. The position
  stays in Active positions. A provider that sets the amount when it
  pays leaves `tokenValue` absent. The position's row then keeps what its wallet
  has left and says so (a dash, never zero, once nothing is), while every total
  (`totalEarnVaultHoldings`) is unknown and gives that reason: a total that left
  it out would be short without saying so. Net principal and earnings wait for
  it (`hasPendingExit`), since the API's totals leave out a position whose every
  share is there, and est. APY weighs only what still earns.
- **Positions and the feed agree before either shows.** First paint waits for
  both (`listingUnread`). A read keeps the feed answer it began under, and one
  that catches a withdrawal the feed has yet to report keeps the position's last
  copy (`isReadAheadOfFeed`). If the first feed reports a pending withdrawal
  after a wallet read began, withhold its total and read again. Without a trusted
  earlier read, withhold the total during cancellation so returned funds cannot
  count twice. If the feed fails, `useHoldingsBalances` withholds totals and
  keeps exits open. Write an operation into the feed only with
  `publishToEarnFeed`, which waits for its first answer: one operation in an
  unread feed would pass for all of them. Discard balances that overlap a change
  to pending or returning funds. Refresh with the latest active operations. A
  failed page of older history never invalidates the current balance.
- **One withdrawal is one row.** The operation that cancels it is never a
  movement of its own (`isEarnMovement`): the withdrawal reads Withdrawal
  pending, Cancelling, then Cancelled. SDP says which (`cancelRequestedAt`, set
  as the cancellation is submitted), so nothing here works it out or overrides
  `canCancel`. The shared observer reads the two together
  (`withWithdrawalsTakenBack`) and writes what it read in one tick, so both
  change in one draw.
- **There is one Cancel.** `canCancelWithdrawal` (the API's `canCancel` on a
  pending withdrawal) decides it everywhere, and `EarnCancelSection` is the only
  place it happens. The section opens where Deposit and Withdraw do, calls
  `POST /v1/operations/{id}/cancel` as it opens, says when the withdrawal was
  requested and what comes back (`earnCancelNote`, and the shares only as SDP
  quotes them), and moves nothing until its own press. Everything else links to
  it (`earnCancelHref`). A delisted position opens it under the table using the
  same withdrawal id. A phone shows the wallet below the strategy name.
  A closed position's withdrawal can still be cancelled. Never add a second way
  to cancel or offer a recovery in the withdraw form.

## Markets overview

`markets/page.tsx` renders `MarketsOverview` (`markets/markets-overview.tsx`).
With Earn on it calls `useHoldingsSummary`, the hook Strategies calls, so the
two share every SWR key and its "In strategies" is Strategies' figure from the
same read: never give it a read or a sum of its own. It reads the shared feed
for Needs action and Recent activity; the settlement refresh comes with
`useHoldingsSummary`. Each recent movement opens its Activity row and each held
strategy its record. "No USD stablecoin balance" shows only once the feed has nothing
on the move, and the failure panel replaces the hero only when a first positions
or wallets read failed. With Earn off it draws DvP's tiles and reads nothing
from Earn; with DvP off it names no trade. Earnings come from the API's custody
position summary on the first positions page, and wait on a settlement as
Strategies' do (see Positions and balances). Both use `useNetEarningsStat`. A
holding off the shelf, or in shares no position records, is in none of its
figures but keeps the hero off zero.
Derivations live in `markets-overview.data.ts`, the tiles rule in
`markets-overview-layout.ts` and the footprint in `markets-overview-frame.tsx`,
both shared with the route skeleton.

## Strategy record

`markets/earn/[strategyId]` renders `EarnStrategyRecord`
(`strategy-record/strategy-record-view.tsx`), whose derivations live in
`strategy-record.ts`. It makes Strategies' reads and no others:
`useHoldingsSummary`, both shelves (`useHoldingsCatalogueShelves`, so a Sandbox
project's mainnet preview rows have records too) and the shared feed. A strategy
no shelf lists reads not found once every shelf has answered. The lookup reads
each shelf's last answer (`lastReadStrategies`), so a strategy the record found
stays while a later read of its shelf fails, and the failed view shows only when
no shelf's last answer lists it; a failed or not-found answer stays while Try
again reads the shelves again (`useRecordLookup`), rather than going blank.
Until the strategy, its holdings and the feed have all answered, the record
shows one skeleton, the route's own (`StrategyRecordSkeletonContent`), then the
whole record at once; once shown it stays, and a later read refreshes only the
block it feeds. The route config
holds the title, mark and back link and, for a member who can write, a skeleton
in the action slot (`actionPlaceholder`) until the page sets its own, so the
header keeps its height on a phone. A title set without actions drops that
skeleton, so the not-found and failed views set an invisible one as theirs.

The header offers Cancel withdrawal while exactly one can be, Withdraw (Redeem
for a par intermediate) where the project holds the strategy and Deposit while
it takes deposits, else the reason it takes none with its (i) when the band
already describes a position or withdrawal. Otherwise the band alone names the
restriction. A member who cannot write sees no actions. Each verb opens its
section in place under the state band (`EarnCancelSection`,
`EarnDepositSection`, `EarnWithdrawSection`, split by `earn-section-preload.ts`,
preloaded once the record is idle) and closes it
pressed again; one section is open at a time, a withdrawal opens on the first
wallet holding its exit, and closing one hands focus back to the control that
opened it. A link's parameter (see Strategies tab) opens its section once the
positions read names the position, then leaves the URL; one this member can't
act on opens nothing. The blocks: the state band, Position (the APY alone where
there is none), Withdrawal requests, By wallet (more than one wallet), Details
and Questions. A missing fact reads Not published or Could not read, never 0
or a dash. So does the band, in the neutral tone, while the project holds the
strategy and the feed has never answered. Position's title row offers Try again
while a read its figures need has failed. Est. earnings and Deposited, which the
API withholds while a movement settles, read Waiting for settlement while one
waits on its provider (`settlingStrategyKeys`), and Withdrawal expired once a
withdrawal went unpaid, since nothing settles until it is cancelled. A value that
includes a pending amount its provider has yet to set reads Waiting for
settlement too. While a targeted read withholds the summary, Deposited
sums the strategy's open positions' own `costBasis` (`withheldCostBasis`), which
the summary's total equals, so it shows as soon as a deposit lands. Once Position
and Deposited are visible, Est. earnings says Updating until the next full read.
The summary counts a shared holding only once, even if two positions claim it.
Derive the unit for the record and each wallet separately (`strategyHoldingUnit`):
only known USD stablecoins can share a total. Show Deposited and Est. earnings
only when all held mints count. While balances refresh, withhold previous
earnings from the summary hint, the position and its wallets.

Withdrawal requests lists the withdrawals the strategy's provider holds, or
held, for the project's custody wallets (`strategyRecordRequests`), each in the
state the API last recorded (`providerRequestState`, which Activity and
Strategies read too: `result.withdrawalRequest.status`, never a deadline against
the clock):
Withdrawal expired (`expired_cancelable`, with `sharesRecoverableAfter`),
Withdrawal pending (from `paymentCanStartAt`), Checking outcome
(`closed_or_unknown`, or an end its withdrawal has not reached, neither of which
promises payment or return), Cancelling, then Cancelled. Under it go the wallet
and the one date that matters in that state (`REQUEST_LINES`), the provider's in
UTC as the review states them. The header cancels a lone one; where several can
be, each row has its own Cancel. Rows open nothing else, since Activity lists the
same movements.

In Details, Deployed's allocation and Liquidity's redemption schedule
open in place, Last transaction links to the explorer on the strategy's
cluster, and Terms links the provider's terms only where discovery verified
them (`termsUrl`). Last transaction counts the withdrawal that closed a
position: the positions read leaves a closed one out, so match a withdrawal with
`isStrategyCustodyWithdrawal`, never by held positions alone.
Open to deposits and Active position need no explanation. Keep the reason
for a closed strategy and pending withdrawal amounts. Questions uses the deposit
picker’s funding mints only where deposits are open. Describe a Jupiter swap
conditionally because only the form knows the wallet and verified routes.
Timing answers live in Questions. Veda's
`redemptionDelayDays` is a share lock after a deposit, so its copy entry words
it as one (`shareLock`) and it never stands in for when a withdrawal pays:
Questions states the lock, and every Liquidity label
(`earnStrategyLiquidityLabel`, on Details, Strategies and the Embed picker)
reads it as a lock, never T+N. Show Pay with only when deposit eligibility
returns a route for a stablecoin the selected wallet can spend. Keep the
strategy's token first. Only preparation simulates the user's actual deposit.

## Data and action seams

- `src/lib/earn-client.ts` is the typed HTTP client with an injected transport.
  `earn-response-schemas.ts` validates reads; shared operation schemas validate
  writes and polling. Never read around it with a cast: a malformed answer must
  fail the read, not reach a figure as `undefined`. `earn-dashboard-client.ts`
  binds that client to the dashboard's routes, and `earn-operations.ts` polls
  operations.
- Deposit, withdraw and cancel are sections on the record page
  (`earn-deposit-section.tsx`, `earn-withdraw-section.tsx`,
  `earn-cancel-section.tsx`), never dialogs.
  Each collects intent, prepares it in place (`useEarnSectionOperation`), shows
  the current operation terms, then requires a press of its own to submit; the
  request and its retry fingerprint come from `earn-deposit-request.ts` and
  `earn-withdraw-request.ts`. While any of its requests runs (a preparation, a
  press, a renewal), its fields and closing button wait, and `onPendingChange`
  holds the record's header verbs, each request's Cancel and the holdings
  toggles with
  them. While locked, `edit` and `switchPosition` ignore changes: Base UI's
  Select calls `onValueChange`, even disabled, once a read drops its chosen
  item, and that edit would drop the operation whose answer is on its way.
  While a section holds a request (`inputsHeld`: terms under review, or a
  request in flight), its fields show what Submit sends, since a submit whose
  answer was lost retries under those terms: Pay with keeps the token the
  amount was entered in (`depositPayment`), its swap and tolerance with it, a
  withdrawal's amount keeps its unit (`earnWithdrawLimitIn`), and From keeps
  listing its wallet or position as last read, so no select settles on its own.
  The read-driven resets below wait until an edit lets the terms go. Once SDP
  accepts the submission (its status leaves `prepared`), the section hands it
  to its toast and closes (`useEarnSubmissionHandoff`, see Submission toasts);
  a refused submit, or one whose answer was lost, keeps the section open with
  its error and its retry. A funding swap reads as one Swap row naming the
  token paid and the strategy's token (`EarnSwapRow`), then its Quoted rate,
  `terms.swap.quotedOutput` over the deposit's input (`quotedSwapRate`).
  Neither shows an amount, so the estimate row keeps `terms.swap.depositAmount`
  beside any estimate, in shares or not and even without a quote. Never pair
  it with the quoted output, which can include tokens that stay in the wallet.
  Only show quoted fees, so a swap has no fee row: Jupiter's `/build` quotes no
  fee and the API refuses a swap instruction that encodes one. The fields come
  from `earn-transaction-fields.tsx`, which both sections share, so keep them
  free of deposit logic.
- The withdraw section's From the position of lists each wallet that holds the
  strategy, and changing it clears the amount and any chosen payout, as does a read that changes
  what the position counts in (a token value gone unread leaves shares), so
  typed digits never change meaning. Amount, Max and the hint read
  the live position (`earnWithdrawLimit`): Max takes the free shares, All once
  every share is free, and the hint says what is free and what is already on
  its way out. Redeem counts wYLDS, named by the copy since the token list
  doesn't, and has no All: Max sends the free amount. The summary
  (`earn-withdraw-summary.tsx`) draws the prepared route's rows: an instant
  exit's estimated proceeds and, only when enforced, its tolerance and
  minimum. Use discovery's `withdrawalSlippage` for current strategies and
  the provider policy for older positions. Label the available share value
  separately from estimated proceeds. Invalidate an unprepared Max when its
  share quantity or unit changes.
  A queued exit shows dates in UTC (`formatWithdrawalDate`, on every surface) and
  labels missing dates as unknown.
  On a mainnet strategy whose token is a swap stablecoin, a Receive as select
  under More options (folded like Other ways to withdraw) lists the stablecoins
  to receive (`earnPayoutMints`), defaulting to the position's
  `suggestedPayoutMint`, which the holdings read asks for
  (`includePayoutSuggestions=true`) and a targeted refresh's detail read carries,
  so the form reads nothing of its own. More options opens on its own while the payout differs
  from the position's token (a suggestion or a held request), so a swap is never
  chosen out of sight. The amount always counts in the position's token. More
  options appears only where the position carries the field, which the API leaves out while payout swaps are off
  and for a strategy with no instant exit, so a delayed-only strategy offers none. A chosen payout adds `payoutMint`, and the summary shows the swap from
  `terms.payout` (`EarnPayoutSwapRows`), which the review Activity opens
  draws too, so no confirmation path leaves the swap out. Operation requests
  advertise `payout-terms` so the API keeps those fields for this tab. Each
  position carries its own suggestion, and switching From clears a chosen
  payout, so one position's payout never rides on another's withdrawal.
  A payout withdrawal that failed on chain also offers the deposit token
  instead: the vault may have paid under its quote and failed the balance check. A completed payout
  withdrawal reports `result.settledPayout` as delivered (`deliveredAmount`),
  unknown while it is.
- A deposit's tolerance follows how it funds (`defaultDepositSlippageBps`):
  Jupiter's default for a swap, else `depositSlippage.defaultToleranceBps`,
  else none sent. A choice holds only while the deposit funds the same way.
  The retry key covers the basis points sent, so the 0.5% preset and a typed
  0.5 are one request. A tolerance outside the API's range blocks Review.
- Max, the available hint and the over-balance block read the wallet list's
  balances (`earn-deposit-funding.ts`); a balance that did not read blocks
  nothing, since the API checks what it builds. The list revalidates when the
  section mounts once its 10 s dedupe has passed. Never fetch balances again
  for the picker. Unread balances leave only direct funding available.
  A read that takes away the token chosen under Pay with clears a typed amount,
  whose digits would otherwise count in the token that replaces it.
  For the same wallet and strategy, keep a still-funded selection and its
  amount across balance refreshes and failed or inconclusive route checks.
  Swap Review waits for a verified route for the selected token. A refusal
  removes the route. Failed checks retry with backoff while the form is open.
- Attribute the strategy to its provider on deposit entry and review. Eligibility
  comes from discovery and the wallet checks below.
- `useEarnDepositEligibility` checks the selected custody wallet before Review
  when discovery declares an eligibility gate. A confirmed freeze applies to
  that wallet and fund. Offer Check again and issuer contact guidance, keeping
  onboarding for wallets that still need approval. A `deposit_ineligible`
  refusal clears stale approval and triggers a fresh wallet check. Failed
  checks block Review. The API rechecks at preparation and broadcast.
  Exits do not read eligibility.
- Queue acceptance and Solana submission never establish a payout. The
  Activity tab rules above apply to every history surface.
- BFF routes under `src/app/api/dashboard/markets/earn` forward the five core
  endpoints, including single-position reads, and the dashboard-only customer routes. Shared operation proxies live under `api/dashboard/operations`.
  Preserve project, environment, auth and idempotency headers through the seam.
- `earn-data.ts` supplies shared discovery and position reads. Activity and
  outstanding exits use current operations.
  Do not add a second history model or obsolete API proxies.
- `earn-integration-snippets.ts` renders the three Embed requests from the
  shared API catalog. The deposit example fills in the selected strategy ID
  and deposit mint.

## Submission toasts

A deposit or withdrawal submitted from its section reports in a toast, as the
design does, never in the section: Earn's exception to a flow that says how it
went on its record, since the section never leaves the record and the design
closes it on the press. The review dialog keeps reporting in place.
`earn-submissions.ts` holds what this tab submitted, outside React, so the work
outlives the section and the page. `EarnSubmissionToasts`, in the dashboard
shell, mounts one `EarnSubmissionToastWatch` per submission, loaded on first
use; with none it loads no code and reads nothing. A watch retains the shared
observer like an open review (`useEarnOperation`), so it adds no read, and keeps
one sonner toast current by id (`earnSubmissionToast`). `earn-section-outcome.ts`
words it: the movement's word, with its direction where the word has none
(Deposit expired), over the review's line, else what moves and its strategy
("$100.00 USDC into Steakhouse USDC"). It loads only
while SDP's own pipeline moves the work (`isEarnSubmissionMoving`) and the
observer still watches it (`EARN_OPERATION_WATCH_WINDOW_MS`). Waiting on a
custody approval (the provider's instructions, its deadline in the viewer's
zone, and its handoff when https), a wallet signature or the provider's
settlement, or once the watch goes cold, it says the same in a toast that stays
until it is updated or closed: sonner never times out or closes a loading toast.
The review and toast share approval instructions and the HTTPS handoff. A
browser timer closes the approval at its deadline, even after reads stop.
An error on unfinished work (`errorUnderWay`) warns with its message over what
the work waits on, even once reads stop. Otherwise, once the
observer stops reading the work (three reads omitted it) or its reads fail, a
toast that names no person's step says what the record does (`refreshFailed`)
instead of loading. Landed, failed, ended or, for a withdrawal, recorded with
the provider that pays it later is its last toast, on the toaster's
timer. A cancellation links to its wallet's balance on Strategies with View
position (`?position=`). Other landed or recorded work links to the transaction. Leaving the project dismisses it
and closing it ends the watch. A shell that unmounts with none mounted again by
the next task (the tab left every project) closes every followed toast, since no
watch is left to finish one, while StrictMode's remount keeps them. While its
toast loads, the record's verb for it spins (`useEarnSubmissionsMoving`) and
keeps its words: Redeem for an intermediate redemption, Cancel withdrawal for a
cancellation, Withdraw for any other withdrawal.

## Operations and recovery

Preparation never signs or broadcasts. `submit` returns 202 after durable
acceptance; workers request signatures, broadcast and track settlement. Keep
polling queued and active operations, including custody providers that require
a signature in another application. Read requests never trigger submission.
Recent and foreground work shares one `operationIds` batch per second, capped
at 100 IDs per request and scoped to the dashboard cache. Recent work stays hot
for 30 seconds, then backs off to five seconds until two minutes and stops.
The active feed stays at 15 seconds; explicitly reopening restores a fast watch. Never add per-row poll timers.
Open reviews, sections and submission toasts subscribe to that same feed cache for provider-settlement updates;
they must not freeze after their fast watch stops or add another provider poller.
Stop an ID's automatic watch after three successful batch reads omit it. Keep
its last financial status and scope the unavailable error to that operation.
Stale feed data cannot restart the watch; explicitly reopening the review can.
Network failures retain backoff and never count as missing rows.

The default activity view polls active work and the newest 50 movement history
entries. The history query excludes preparations before pagination.
Older pages load on demand and keep their snapshot while expanded. In that case
Markets reads a live newest page without changing the saved cursor. The tab
row's read stamp returns Activity to the newest page. Paging state lives in one
cache key every reader shares (the stamp refreshes the workspace's reader, not
the list's), so a refresh clears a failed page, drops one still loading, and
holds Load more until the newest page is read. Retain a pending row until shared observation
resolves its outcome, even if it leaves the active feed. Completion from
either feed or detail must refresh holdings on Strategies and Activity alike:
`useHoldingsSummary` watches the feed (`useEarnOperationStatusChanges`) and
refreshes what a settlement changed (`refreshSettledHoldings`), so the holdings
workspace, whichever tab is open, and the Markets overview get it by calling it.
A transaction's View in Earn (`earnMovementHref`) opens
`?tab=movements&transaction=<earn movement id>`. The holdings workspace reads it
(`useEarnActivityLink`) and hands it to the list, which clears its Filter,
turns to the page of the row whose operation id or `earn.movement` reference
matches (`usePagedList`'s landing), marks it and scrolls to it. The
workspace's dialog state opens the review of linked work still under way, once
per link: a preparation, which Activity never lists, is reached only that way.
When the loaded feed has no such row, one read (`useEarnLinkedOperation`,
`GET /v1/operations?movementId=`) returns the operation behind the movement, a
queued payout's withdrawal included, and the list places it by date without
paging. That row never enters the feed's cache, so Needs action and the status
watch see only the feed, and a failed or empty read names nothing. The lookup
turns off the dashboard's `keepPreviousData`, which would mark the last link's
row while a new one reads. Once shown, the row drops
`transaction` from the URL and stays marked for that visit, so switching back
to Activity later opens unmarked. A cancellation refreshes holdings and
cash observations without becoming withdrawal proceeds. A cancelled Hastra
redemption reports no settled amount; the wYLDS it left in the wallet comes from
the live position read.
Timestamp-only updates must not trigger another balance read.

Handle every `nextAction`: `submit`, `sign_transaction`,
`sign_in_provider`, `wait` or `refresh`. The word already says SDP is moving the
work, so a `wait` gives its reason only beside an error. A withdrawal arrives on the API's
route; `earn-withdrawal-routes.tsx` shows it as the review's Route row, copy
keyed by route id (`core.routes`, `core.routeNotes`), never the API's English
label. A queue's card and Route row add its `discountBps` and
`fillWindowSeconds` (`core.routeDiscount`, `core.routeFillWindow`). Once
submitted, the row drops its timing, which the line under the word gives as a
date, and an instant route drops the row. The review
drops `terms.description` where it repeats the route's name, and a cancellation
says what comes back instead (`earnCancelNote`). For a custody wallet
(`submit`), "Other ways to withdraw" lists the other open routes.
Choosing one re-prepares the same operation through version-bound refresh,
followed by separate review and submission, so route cards are toggle buttons
that commit only on a press, never on an arrow key. An owner wallet that holds
`sign_transaction` bytes never gets a switch. A preparation refused with
`withdrawal_route_unavailable` (parsed with the shared schema in
`earn-withdrawal-route-refusal.ts`) offers a button per route in `details.routes`,
which prepares again with that `route`. Only the API can decide whether a
message is safe to replace. A pending or uncertain provider outcome remains
`wait`. Refresh prepares new terms only before submission acceptance, for separate
review and submission. An open custody review renews its action after 25
seconds while visible. Use the same version-bound Refresh action as route
selection and pause confirmation until the new terms arrive. Use the prepared
fee entry to show the Solana network fee and payer. For an async-only wallet,
the custody provider sets the fee and the source wallet pays it. Reserve the
unavailable-quote label for missing quotes. Account rent has its own row.

Definitively failed submissions stay terminal. A new intent needs a new
deposit or withdrawal request.

Needs action (`earn-needs-you.ts`, read through `useEarnNeedsYouItems`, which
lists nothing for a member who cannot write, and drawn by `EarnNeedsYouBlock`
under the Strategies summary and on the Markets overview) lists what waits on a
person, derived from the operations feed with no store of its own:

- Each custody withdrawal whose provider request ended unpaid
  (`expired_cancelable`, the record's Withdrawal expired), so it can be
  cancelled: one row per request whatever came after it on its position, waiting
  since `sharesRecoverableAfter`, which the API sets before a request can
  expire. It leaves once it is being cancelled; an owner wallet's request is its
  owner's.
- The latest deposit from a wallet into a strategy failed, or expired
  unconfirmed (one its owner cancelled does not count).

An item leaves on the read that resolves it or brings a newer attempt. A
preparation closed unsigned is not listed: closing its section or review leaves
it `prepared`, and nothing moved. An unpaid withdrawal opens where it is
cancelled (`earnCancelHref`). A deposit opens its strategy's record, where
Deposit is, while a shelf lists the strategy, else its Activity row.
Strategies heads the block with its count ("2 actions required") and names each
row's kind (Withdrawal expired, Deposit failed, Deposit expired)
beside a chevron; the Markets overview keeps "Needs action" and its count over
plain rows. Past five rows the footer reads Show all activity, never a count:
Activity has no Needs action filter. A row has no token mark, so its amount
names the token (`formatMovementTickerAmount`). Each line says what to do and
names its wallet (`earnMovementWallet`), since two wallets can hold the same
amount in one strategy, so the block waits for the wallet list. A refusal reads
as its wallet beside the API's own words ("Treasury · Vault deposits are
paused"), since depositing again may not help. Waits round to the minute or hour
(90 minutes reads 2h). The Strategies tab label counts the items
(`useHeaderTabCount`) while the holdings workspace
is mounted, so on Strategies and Activity; Customers and Integration never read
the feed and show none. The feed holds the newest page of history and any older
page a reader loaded, so an older failure appears only once Activity loads its
page. Files, components and message keys keep `needsYou`.

The read stamp in the tab row (`TabRowReadStamp`: the Wallets row's `ReadStamp`,
worded as the read's age) shows when positions last read and is the one refresh
of everything on Strategies and Activity: positions and wallets once each, both
shelves, whose errors say to refresh, and the activity feed with Activity's
filtered reads. Try again in a block reads only what failed.

Persist retry keys before sending (`earn-operation-keys.ts`, which stores each
request with its key and refuses to send one the browser can't keep). A lost
response retries the same request and exact signed bytes. Wire amounts stay
fixed across an ambiguous retry, Max's included; live quotes and balances cannot
change the retained request. Do not prepare another transaction because an RPC
read is missing or a signature expired. After an accepted submit, refresh stays
unavailable. Show Cancel only with `canCancel: true` and management authority.
In the review it discards a preparation or, for async custody, requests
best-effort cancellation before dispatch or during pending approval. Past the
preparation it names what it stops, Cancel deposit or Cancel withdrawal, since
Cancel alone beside Close reads as closing the dialog. On an
operation that is itself a cancellation it reads Keep withdrawal, which is what
stopping one does. When `cancelRequestedAt` is set, remove the approval prompt,
read Cancelling until the work is sent
and keep polling the same operation until it ends: it can still settle. Once a
provider holds the withdrawal, the review links to its Cancel section (see
Pending withdrawals).

The API deploys first and omits hidden quote details for dashboard sessions.
The proxy also strips them so older tabs stay readable when the API starts
returning them again. List and detail reads request `custody-deadline` in
`sdp-operation-features`, and every operation request asks for `payout-terms` and
`payout-movement` (a queued withdrawal's `result.movementId`, which Activity opens).
Reads also request `request-amount` to value a queued withdrawal at the amount
observed on the request, falling back to the quote until then. Writes advertise
`withdrawal-cancellation`. Older tabs must reload before an unnamed full
withdrawal because they sent that same request to get shares back.
For `sign_in_provider`, show `nextAction.expiresAt` in the viewer's time zone. Earn
allows 24 hours from accepted submit, or five minutes for swap-funded deposits.
After the deadline, stop prompting for approval. Keep polling through
`CUSTODY_APPROVAL_EXPIRED` with `wait`. Never offer a replacement on timeout.
The input blockhash does not determine the provider approval deadline.


## Positions and balances

Use `discover=true` only with an explicit wallet ID or owner address. It adds
verified pre-existing holdings within the integrated catalogue; default reads
cover tracked positions. Preserve API coverage and unavailable-read metadata.
Discovered acquisition dates may be null. Unknown cost basis means unknown
earnings, never zero principal or profit equal to the imported balance.

A wallet can hold a strategy's shares with no position behind them
(`unrecordedShareMints`), and anyone can send it some. They never withhold a
figure: each counts what SDP recorded, and the (i) by In strategies and the words
beside the record's Position say it excludes them. A strategy with no position
reads Outside SDP. While a wallet or the shelf can't be read, no one can say
what a figure excludes, so it is withheld. SDP's own withdrawal closes a
position before its wallet is read again, so the positions as of that wallet
read count too (`usePositionsAtWalletRead`).

Use paired position and funding-wallet refreshes after an operation obtains a
movement reference. Pass `afterMovementIds` into positions and retain the
returned minimum-slot read context until both snapshots succeed. Coalesce
completions and refresh only affected positions and wallets. That targeted read
cannot certify the portfolio summary, so `useEarnVaultPositions` withholds it
until the next poll and carries the last certified one as `lastCertifiedSummary`.
The API withholds `earned` for 30 s after settlement (`LIVE_READ_LEDGER_MARGIN_MS`).
When a full read has the principal and live value but lacks earnings, the
matching completed operation's `updatedAt` helps time the next one or two
polls (11–15 s instead of the usual 15 s). The timestamp only schedules the
read. Never compute earnings from the two figures on screen.

`holdingsEarnedPending` also treats a missing `costBasis` in the carried summary
as pending because that summary predates the movement. The ledger states no
`costBasis` while a movement is unsettled, so
a strategy with a custody movement SDP is moving (queued, signing or
confirming, per `earnCustodyStrategiesInFlight`) waits too. `useHoldingsSummary`
keeps it waiting until the next read lands, because the feed can report the
movement done a render before its settlement refresh starts. One waiting on
its provider (`settling`) reads as a dash, as does any other withheld total.
Retain one `minimumSlotMovementId` proof per position plus still-pending
movements, never all completed movements. Keep polling single-flight and quiet.
Missing shares or token value remain unavailable and cannot acknowledge a
paired refresh.
Use decimal strings and exact decimal helpers, never `Number` for money.

## Catalogue and availability

Strategy visibility, executability and wallet funding are separate decisions.
Discovery returns the Earn shelf (`@sdp/types/earn-shelf`); the dashboard never asks for
catalogue-only rows. Every surface lists the project's own shelf. The Strategies tab
alone adds another cluster: a sandbox project shows the mainnet shelf as a preview
(`cluster=mainnet-beta`) below its devnet shelf, and the dashboard curates
neither shelf. Show returned rows even when deposits are unavailable
(another cluster or adapter). The Strategies tab's rows carry their reason.
The Embed picker lists fundable strategies first, then the remaining ones.
The selected strategy's reason appears below the picker alongside its code.
Earn has no organization gate (ADR 0002), so a provider's access entry
refuses a deposit only when the deployment lacks its credentials or doesn't run
it; `entitled` is never read. The API owns filtering; the dashboard's deposit check
(`earn-deposit-availability.ts`) follows discovery's `capabilities` and never carries a copy of the shelf. Display APY basis and
observation time; do not imply stale or unavailable APY is a current quote.
Provider-unconfigured reads degrade to a quiet notice. Inspect error codes,
not only HTTP status, when describing unavailable execution.

Every discovery strategy includes `requiresKyc`, `requiresKyb`,
`geographicallyRestricted` and `termsUrl`; validate them with the shared
participation schema at the client boundary. Preserve `null` for unknown or
conditional requirements, and use only verified provider terms links.
Geographic restrictions describe provider terms, not SDP IP enforcement.
These fields do not establish a wallet's approval or replace live admission;
never use them to block existing-position withdrawals.

Hiding a provider removes discovery and new deposits, not its tracked holdings
or exits. Do not apply the Earn shelf or new-deposit entitlement to those
withdrawals. Discovery currently has no polling or focus refresh; an open list
needs Refresh/reload after a visibility change. Server admission still refuses
disabled deposits even while a loaded list is stale. The tab row's read stamp
re-reads the shelves with the holdings.

Only Solana addresses render. Render provider position labels as supplied.
Keep cluster checks and provider availability at the shared seam, including
the Strategies tab's mainnet preview rows, visible but unavailable to a sandbox
project.

## UI rules

Use the existing release-channel segment gates and flags in
`src/flags/definitions.ts`; do not introduce environment-variable twins.
Edit English `messages/en/dashboard-earn.json` only. Translation updates land
separately.

Use `@sdp/design-tokens`, shared UI primitives and the established row, summary
and table blocks. Keep Inter, status as words and `tabular-nums` for numbers;
monospace is only for code. A note under a field or above a section's actions is
`text-meta text-secondary`: Tailwind emits nothing for a size the token scale
lacks, so `text-caption` left those notes at the inherited 16px. Deposit and
withdraw never open a dialog, nor does cancelling one; the review uses
`EARN_TRANSACTION_MODAL_FRAME`. A section opens and closes by easing its height
(`EarnSectionReveal`, `earn-action-section.tsx`), at once under reduced motion.
Its exit reports to `AnimatePresence` a microtask later: an exit that ends
inside the child's own layout effect runs before `AnimatePresence` counts it,
so the report is ignored and the section never leaves. Input steps are forms; money
execution requires its own button and never submits on Enter. A `TableCell` reads in the secondary ink unless it
names its own (the theme maps its default `text-text-high` there), and the
design sets names and amounts in full ink, so those cells say `text-primary`.

Every strategy, DeFi vault or RWA fund, has one record page. Providers differ
only in data: the composition snapshot discovery attaches, catalogue fields, and
their entry in `strategy-details-copy.ts` (wording and a source link, never
figures). Never branch the page on provider and never add a hover popover: a
line's disclosure opens by click or keyboard. A fact the strategy does not
report is stated as a gap, never an invented or zero figure.

An amount in the strategy's own share mint reads as shares
(`formatShareAmount`), and no other mint does. A withdrawal's token input sizes
the redemption. Review shows shares and estimated proceeds. Keep network fees,
rent and queue discounts separate.

The stored quote retains `terms.providerFee` and `terms.minimumRemainingShares`.
Review omits both. Only an explicit zero fee means No fee. A positive estimate
already factors into shares or proceeds. A partial exit may leave fewer shares
than the selected route currently accepts. Never resize the withdrawal.

Keep loading, empty and error states at the ready layout footprint. Long names
wrap or clamp inside child spans; amounts remain whole. In a table cell,
`wrap-anywhere` breaks dollars mid-number, since they have no space to wrap at.
In a `DetailRow`, use `fit="figure"` for amounts and `fit="wrap"` for names.
Design-system `cn` joins classes without Tailwind merging, so conflicting parent
classes are unsafe.

### Amounts

Every Earn surface states money in dollars. A USD stablecoin counts at face
value, by its mint (`isWellKnownUsdStableMint`, `@sdp/types/well-known-tokens`),
never by its ticker. Any other token keeps its own units, since SDP records no
price for it. Shares stay shares, a network fee stays in SOL and an exchange
rate stays token to token. The viewer's locale sets the dollar sign, as it does
for Payments: `$24,180.00` in English, `24.180,00 US$` in Spanish.
`earn-format.ts` writes every amount, so no surface formats its own:

- `formatEarnAmount`: `$24,180.00`, `12.00 USDY`. For a figure whose token is
  named beside it, or a total across several.
- `formatTickerAmount`: `$24,180.00 USDC`. For a line where nothing else names
  the token: a review, a toast, Needs action, a customer's history.
- `earnRowAmount`, drawn by `EarnRowAmount`: a row beside a token mark, in a
  table or the overview's hero. The dollars stand alone where the mark draws
  their token, which only a screen reader hears. Where the mark draws another,
  the token's name goes under them. A token kept in its own units says No USD
  price there.
- `formatEarnings`: signed, `≈$0.00` for a change under a cent, with its sign
  and every digit in the hint.

Total amounts with `sumByUnit` (`earn-unit.ts`): the USD stablecoins as one
dollar total, then each other token on its own. An unread part withholds its own
unit's total and no other. A field that counts in a USD stablecoin shows that
sign before the digits (`EarnAmountField`'s `mint`).

Digits follow the dashboard-wide rules in `src/lib/token-amount-format.ts`,
chosen by `AmountPrecision`. All of them cut, so a displayed figure always
begins its review figure:

- `display`: two places, `<$0.01` for dust. The default.
- `review`: up to six significant digits, at least two places. The review
  dialog, the deposit and withdraw summaries and route cards, where a quote and
  its minimum must not read alike (`$0.999999` and `$0.994999`).
- `exact`: every digit, for a network fee, an exchange rate and the hint behind
  est. earnings.

## Checks

Use Vitest with a jsdom docblock for DOM tests. Mock the data/client seam and
cover review before execution, unknown outcomes, retries and refresh behavior.
Run the Earn unit suites, web typecheck and Biome. Browser checks
require the app's built-in Browser; report when it is unavailable.

Local setup and RPC rules live in `packages/sdp-earn/CLAUDE.md`. Run SDP-owned
services locally; do not load shared runtime secrets for a local demo.

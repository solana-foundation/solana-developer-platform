# ADR 0015: Activity is one ledger, and deposits are recorded into it

- **Status:** Accepted
- **Date:** 2026-12-15
- **Deciders:** SDP engineering
- **Related:** `apps/sdp-api/src/services/payments/deposit-sync.ts`; `apps/sdp-api/src/cron/wallet-deposits.ts`; `GET /v1/transactions`; `GET /v1/transactions/summary`; `unified_transactions` view

## Context

Home's Recent activity merged three reads: persisted Payments transfers,
each wallet's chain history read live through `includeObserved=true`, and
Issuance activity. Transactions and `GET /v1/transactions` read the
`unified_transactions` view instead. The two disagreed:

- A deposit SDP did not send (an external transfer into a project wallet)
  existed only in the live read. Transactions and the API never listed it.
- An Earn deposit's receipt token arrived in the same transaction as the Earn
  movement, so Home showed it a second time as an incoming payment.
- Home's live read fanned out to the RPC per wallet on every load, under a
  metered quota, and missed every module Home did not merge.
- Home's today's volume read each wallet live too: the newest 20 transfers per
  wallet, both directions, anything on chain. It counted sends signed outside
  SDP and any token sent to the wallet, stopped short of a busy day, and
  showed nothing when one wallet's read was slow.
- Payment-request settlement took the first transfer recorded under the
  payer's signature. Any other inbound row under that signature made a valid
  payment fail with a conflict.

## Decision

1. **The ledger is the one activity read.** Home's Recent activity is the
   first rows of `GET /v1/transactions`, read by the same caller with the same
   permissions, so Home, Activity and API clients see the same ids, kinds
   and order. Every activity list (Home, Activity, Payments' and Earn's Activity
   tabs) opens a row at `/activity/[id]`, which keeps the Explorer link and links
   to its module's own record.
2. **Deposits are recorded, not synthesized.** A finalized, successful inbound
   SOL or token transfer into a custody wallet (its address, or its own
   associated token account) is written to `payment_transfers` as an inbound
   `transfer` with `observed_at` set. It reads as kind `deposit` with a stable
   `xfr_` id, and records what the recipient can spend: a Token-2022 transfer
   fee withheld in the wallet is not counted, and one whose schedule the mint
   no longer keeps, or whose mint can no longer be read, leaves the amount
   null rather than estimated. A payment
   request settles on such a transfer only when the transaction bounds it
   above the request: the account's gain, plus what left it, less every other
   credit at its full amount. Short of that the payment is unproven, not
   short: the candidate stays unresolved for a later scan. Only SOL, the well-known tokens
   at their mint on the wallet's cluster, and tokens the project already
   deals in (issued by its organization through SDP, or named by one of its
   payments, payouts or payment requests) are recorded: anyone can send a
   wallet a token, and an airdropped one is not the project's activity. The
   wallet's balance and live read still show it.
3. **Sends signed outside SDP are recorded too.** The same read records each
   movement out of the wallet (its address, or its own token accounts) under
   the same token rule, as an outbound observed `transfer` with what left the
   wallet: kind `external_send` when it went to an address outside the
   project. A move between two of the project's wallets is one movement, so
   it is one row: kind `internal_transfer`, the receiving wallet's inbound
   row, at what it can spend. Whichever wallet's sync reads the move first
   writes that row, in the same transaction as its page: a move into another
   active wallet's address or associated token account is written by the
   sender as the receiver's row, so it never waits on a read of the receiver
   that may not come or may stop short of it, and the identity in point 4
   (which has no direction) makes the receiver's own read add nothing. A move
   into one of the receiver's other token accounts, which its sync does not
   record, is recorded outbound by the sender and reads as `internal_transfer`
   too. A move to the wallet's own address is not
   recorded. A wallet filter matches a Payments row by the wallet's address
   on either side, so the sending wallet lists the move, and a payment SDP sent
   into a wallet from another lists on both. The contact is matched at the
   other side's address: the sender's for a deposit, the recipient's for a
   send.
4. **One row per movement.** An observed row's identity is its project,
   signature, outer instruction index and inner instruction index (null for a
   top-level instruction), enforced by a unique index. A replay adds nothing;
   two identical transfers in one transaction are two rows. Two custody
   wallets of a project at one address (two connections to one key) record a
   movement once: the lowest active id syncs the address, and either wallet's
   filter finds the row.
5. **A module's operation owns its transaction.** A movement is not recorded,
   and its transaction body is not read, when the project's ledger already
   holds an SDP operation with that signature (an Earn deposit, a send between
   project wallets, an issuance, a ramp delivery), or when it is the verified
   delivery of an Earn withdrawal a provider settled into the wallet in its own
   transaction. When the operation is recorded later, the next sync of that
   wallet deletes the deposit, for deposits recorded since a week before the
   wallet's last finished sync. A payment request owns one instruction, not
   its transaction: it settles on the movement at the verified instruction (the
   last one, which carries its reference), recorded as the sync would record
   it (sender, contact, block time and network fee, attributed by the same
   builder), adopting the deposit the sync recorded there first. Settlement
   reads the transaction once, at `base64`: only the raw body keeps every
   account of the paying instruction, so only it proves the reference. The
   raw body is normalized to the fields the builder reads from a jsonParsed
   body (`raw-transaction-evidence.ts`, with parity tests); a transaction with
   a token instruction the normalizer does not decode is attributed from the
   jsonParsed body instead. Until the body and its block time can be read, the
   candidate stays unresolved. It never takes another movement in the same transaction, even an
   equal transfer from another sender, and those stay deposits. A transaction
   an SDP operation already recorded is that operation's, and the request
   never settles on it.
6. **The existing crons keep it fresh; reads only ask.** A list that can
   include deposits (`GET /v1/transactions`, `GET /v1/payments/transfers`,
   with or without `includeObserved`) marks up to 200 of the project's
   wallets as wanted, least recently synced first, in one statement with no
   chain I/O. The same statement names the wallets that are due on the
   `sdp_deposit_sync_wanted` channel, and the worker syncs them within
   seconds; a wallet synced in the last 60 s is skipped. The
   `sync-wallet-deposits` cron drains the rest each minute for up to 45 s,
   three workers each claiming one due wallet only when it starts it, and any
   wallet with history still to read whoever started it. The chain watcher wakes a watched wallet's sync
   14 s and 30 s after it changes, whatever its last sync (a later change keeps
   a wake already due, so a wallet that keeps changing is still read); the wake reopens a
   `read` wallet as `reading`, so a wake that fails or stops part way stays due for the
   cron. A wake that finds the wallet held or backing off is noted (`woken_at`),
   and the next claim reads it again.
   Sync state is one row per address of a project
   (`wallet_deposit_syncs`, 0317): custody wallets at one address (two
   connections to one key) share its scan, lease and last full read, and the
   lowest-id active one records its deposits. Every claim takes the address's
   lease, and every page commit checks it, so two workers never sync one
   address at once.
7. **Each address is scanned between two signatures.** For the wallet and
   up to 24 of its token accounts in a mint a deposit is recorded in (well
   known on the cluster, or the project's own; accounts in any other mint are
   never read, so junk accounts cannot crowd the real ones out), those part
   read first, then those never read,
   then the least recently checked, so a wallet with more rotates through
   them, a sync reads `getSignaturesForAddress` at
   `finalized` from the newest signature back to the last one it finished
   (`until`). A scan that runs out of budget saves where it stopped and
   resumes there; the checkpoint moves only when the whole interval is read,
   and an interval finished on a later sync reads what arrived since before
   the address counts as read.
   A transaction body the node does not have yet cuts the page at that
   signature: the sync records what came before, leaves the rest for the
   next sync, and does not back off. Every body read is charged against the
   sync's budget of 300, found or not; a page the budget cannot cover is cut
   the same way, and a spent budget lists no more pages. During a wallet's first sync, the first
   interval of each address reads at least its newest 200 signatures and back
   at least 24 hours, so the viewer's whole day is covered. A token account
   found after that (opened since, or in a mint that became recordable) is
   read all the way back, and once an address has been read, later intervals
   are read in full. Older history is not
   imported. Every token account found is saved to the scan before any of its
   history is read, so one that closes before its first page still gets read. A wallet reads
   `current` only once every token account has been read through since the
   wallet's last full read, so a wallet with more than one sync's accounts
   stays part read until it has rotated through them, however far apart the
   passes run. A token account missing from the
   owner's open accounts is still read, first, until a read finishes a minute
   after it went missing (the open-account read is `confirmed`, the history
   `finalized`), then dropped; only a read that finished cleanly, new head
   included, retires it.
8. **Freshness is part of the answer.** `GET /v1/transactions` returns
   `depositSync` when the list can include deposits. It is `updating` while
   a marked wallet has not been read in the last two minutes or is part way
   through a read, and `current` otherwise, with the time of the oldest last
   read. Two minutes is above the minute cadence, so the status holds steady
   while someone keeps reading. The dashboard says "Updating activity" and
   reads every 4 s while it is `updating`, for at most two minutes.
9. **Totals come from the ledger.** `GET /v1/transactions/summary` sums the
   rows a list with the same filters returns, per token, exactly, in the
   database, over at most 31 days, counting `succeeded` rows by default. A
   well-known token an older row stored by name (`SOL`) counts under its mint. Home's
   today's volume is that summary for Payments from the viewer's local
   midnight: SDP's payments and the deposits it recorded, the rows Recent
   activity lists. A send signed outside SDP is not SDP activity, and a move
   between the project's wallets is not volume: a summary leaves
   `external_send` and `internal_transfer` out unless its `kind` filter names
   one. While `depositSync` is `updating` the volume is a floor.

## Consequences

- Transactions and the API list deposits, and Home lists Earn and DvP
  activity it used to miss.
- Home reads no chain. While someone reads, a wallet is synced about once a
  minute, and a sync with nothing new costs one token-account read and one
  signature read per address. Today's volume is one summary query instead of
  a live read per wallet, covers the whole day, and starts at the viewer's
  midnight rather than UTC's.
- A deposit appears within seconds of the first read that finds its wallet
  due, and about a minute after it lands while a reader stays. A late
  deposit can sort before a cursor already consumed; clients restart from
  the first page.
- A wallet's first sync shows its last 24 hours and at least its newest 200
  transactions per address. Older history stays readable through the
  wallet's live activity read.
- A recorded deposit an operation claims later is deleted, so its id stops
  resolving; a deposit a payment request adopts keeps its id and becomes
  `request_deposit`.
- Rollback: the previous revision lists recorded deposits and observed
  settlements as persisted transfers and skips their signatures in its live
  read, so nothing is shown twice. It settles a payment request on the first
  row under its signature, so a request whose transaction also holds another
  recorded deposit can be refused until the new revision is back. A revision
  from before 0319 lists recorded sends as `pay` and internal transfers as
  `deposit`, and counts them in its totals, until the new revision is back.

## Operations

- Cron `sync-wallet-deposits` (cluster scope, `observes`), its wake lane
  `sync-wallet-deposits:wanted`, and the chain-watcher wake.
- State per address in `wallet_deposit_syncs`: `status` (`unread` until the
  first full read finishes, `reading`, `read`; transitions in
  `WALLET_DEPOSIT_SYNC_TRANSITIONS`), `synced_at`, `woken_at`, `scan`,
  `failures`, `retry_at`, `last_error`, and the lease. The first read's cap
  applies while the address is `unread`. A part-read address resumes after
  5 s; a failed one backs off up to 15 min, whichever wake or claim reaches
  it. A scan state that does not parse fails the claim.
- Wake notifications name at most 50 wallets each.
- Log events: `sdp_api_deposit_sync` (per finished sync: signatures,
  transactions, deposits, gaps, deposits released to operations),
  `sdp_api_deposit_sync_failed` and `sdp_api_deposit_sync_lost`.

## Rollout

1. Migrations only (0305 to 0309): observation columns, the movement identity
   index, a plain signature index, signature uniqueness among SDP operations,
   then the drop of the global `payment_transfers` signature constraint. Until
   that drop, a recorded deposit could hold a signature an SDP operation needs
   (a ramp delivery, a payment request), so no deposit is written before it.
   #3273 shipped them; #3297 deferred them so prod could first deploy the build
   before them, and they reland with step 2.
2. The sync, the API fields, the dashboard and the docs, with 0317
   (`wallet_deposit_syncs`).
3. Recorded sends, with 0319, which widens the observed-row shape check to
   either direction (`NOT VALID`). The view's `kind` keeps the kinds the
   previous revision parses (an external send reads `pay`, an internal
   transfer `deposit`), and the current kind is the added `ledger_kind`
   column: the view is replaced while that revision still serves, and stays
   after a rollback to it. The revision before read past sends without
   recording them, so every scan state this revision writes carries `sends`,
   which the previous revision drops when it rewrites a state. An address read
   through without it is read again from its newest signature in two steps.
   First down to the old checkpoint (`floor`), uncapped, as an ordinary
   interval above it, so a previous revision that takes the address over
   mid-backfill finishes it as its own, every deposit included. Then, from the
   last signature that step read, a first interval below it (the last 24
   hours, and at least the newest 200 transactions), the checkpoint read
   again; no checkpoint moves back. An address the previous revision reads
   during the rollout, or after a rollback, is backfilled again; the sends it
   read past while it served are recorded only as far as that backfill
   reaches. The backfill costs one first read per address already synced.

Rolling back step 2 stops recording and leaves recorded rows readable. Step 1
is not rolled back: the dropped constraint guarded nothing any code relies on.

## Later

- A history reader built on `getTransactionsForAddress` where the provider
  supports it, behind the same scan.
- Import of history older than a wallet's first sync.
- Retiring `includeObserved` now that sends are recorded, once nothing reads
  it.
- Folding `ledger_kind` back into `kind` once no serving or rollback revision
  predates 0319 (a breaking view change in a migrations-only pull request).

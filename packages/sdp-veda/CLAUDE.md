# @sdp/veda — agent notes

Kit-native deposit **instruction building** for Veda's SVM vaults, plus the live
position read. It builds unsigned plans and reads chain state; it never signs,
never submits, never touches a database, and holds no runtime credential —
Veda's vaults are reached entirely on chain. The API coordinates submission and
signing: external owners sign with their wallet; Treasury uses the
organization's configured custody provider.

Read `packages/sdp-earn/CLAUDE.md` for the catalogue side (what a Veda vault row
IS) and ADR 0002 for the pluggability invariants. `packages/sdp-kamino` is the
precedent this package mirrors, and the differences from it are the interesting
part of this file.

## Deployment state: devnet and mainnet confirmed

`VEDA_DEPLOYMENTS` in `@sdp/types/veda-programs` carries the separate devnet
Test Vault and mainnet USDC PRIME (id 0) / OUSD PRIME (id 1) deployments, on
the program set Veda redeployed in December 2026 (PRO-1960). The table holds
one program set per cluster, so replacing a deployment replaces its exits too:
only do that while no SDP position holds the old vaults' shares.
`VEDA_MAINNET_VAULTS` pins Veda's supplied names, state addresses, deposit mints
and share mints. The catalogue feeds these rows to the dashboard; there is no
second UI vault list. Production exits use BoringQueue's `request_withdraw`.
The daily-data feed is separate and is not required for on-chain operations.

The SDK carries no defaults by design: `createVedaClient` takes every program
address at runtime and "does not include default addresses or infer one
program from another" (the `declare_id!` values inside its IDLs exist on
neither cluster). The addresses are deployment CONFIGURATION Veda supplies.

## The kit-version firewall

`@vedatech/svm-sdk` is built against `@solana/kit` **7.0.0**; the repo's
catalog (`pnpm-workspace.yaml`) pins **7.1.1**, and pnpm nests the SDK's own
copy (the tree carries four kit versions — 2.3.0 via klend-sdk, 6.10.0 via
mosaic-sdk, 7.0.0, 7.1.1). `src/sdk.ts` is the only module that may import it.
Everything crossing this package's surface is the catalog's `@solana/kit`,
`@sdp/types`, or a **decimal string**.

Every cast at that seam is a structural re-label, not a coercion: kit's
`Instruction` is a plain object with `programAddress`, a numeric `AccountRole`
and `Uint8Array` data in both copies, and the client converts to base64 strings
and numbers before anything leaves.

`sdk-construction.test.ts` greps this package's own source for the rule, because
it is invisible to the type checker.

## It is the SDK's only owner, and that is enforced

`@vedatech/svm-sdk` is public on npm (it began private; the scope opened during
this integration), but it stays confined to this one package —
`scripts/check-veda-dependency-boundary.mjs` enforces it. The confinement is
about the kit-version firewall above and about pinning the SDK's IDL/ABI
assumptions to exactly one import site, not about credentials: a second owner
would put another nested kit major in front of code that never asked for one.

## Money in requires a way out

`assertVedaVaultUsable` runs `validateDeployment()` **and**
`validateCompatibility({ requireQueue: true })` before any deposit is built.
Requiring the withdrawal queue on the DEPOSIT path looks like the wrong
capability to demand until you read it as ADR 0002's exit-safety rule: the queue
is Veda's durable exit, and SDP will not open a position in a vault whose exit
infrastructure is not configured and wired to that vault.

It gates only the way IN. The catalogue read, position reads, instant exit and
queued-exit lifecycle never call it, so it can never trap funds — only decline
to create them.

Verdicts are cached per (cluster, endpoint, vault) for ten minutes.
**Failures are never cached**: an incompatible or unreachable deployment is
re-checked, not remembered.

## Instant and queued exits are separate, implemented capabilities

`VedaVaultDirectClient` implements `buildVaultWithdrawal` (ADR 0003 — "instant
lands first, and alone"): burn shares, receive the vault asset, one
transaction, prepared through `POST /v1/earn/withdraw` and executed by the
shared asynchronous operation worker. Kamino uses the same API lifecycle. `quoteVaultWithdrawal` (`supportsVaultWithdrawQuote`) is the read
the exit floor derives from, exactly as `quoteVaultDeposit` feeds the deposit
floor. `minAmountOut` is the caller's choice: without one the build passes the
SDK an explicit zero floor (never a bps tolerance) and reports no accepted
floor, because a default exit floor only fails withdrawals when the vault's
rate falls, which is when holders most need out.

The exit build deliberately does NOT run `assertVedaVaultUsable`: that check
demands the withdrawal QUEUE and exists to stop money going IN. The vault's
own refusals — `RESTRICTED_REDEMPTION` when a withdraw authority is set,
`SHARE_LOCKED` inside the post-deposit lock window — surface as
`WITHDRAW_REFUSED` with the SDK's own sentence, which the API maps to a 400.

Veda's OTHER exit is exposed through `EarnVaultQueuedWithdrawProvider`, not the
instant movement interface. The package reads live queue limits and exposes the
shared BoringQueue 90-day maximum deadline, previews and builds the request,
returns its deterministic request PDA, reads open/request state, builds
post-deadline cancellation (handing back the live request it read, so the API
proves the escrow from it without a read of its own), and parses
requested/cancelled/fulfilled events.
Veda's solver owns fulfilment; SDP observes that landed account/event truth and
never treats the SDK preview in `expectedRequest` as settlement. Both
capabilities are reported independently. SDP prepares the instant exit while
the vault allows it and the queue only when it doesn't, labelled `delayed`, or
when the caller names it (ADR 0013); it never substitutes one for the other
on an outage.

Durable reads use `finalized` commitment for nonce, quote and timing. Previews
and builds use `confirmed`. A closed request alone cannot establish settlement.
Pass the finalized JSON receipt to the SDK's `parseTransactionLifecycleEvents`
with only the configured queue program. Requests appear in logs, but solver
fills can appear only in Anchor event CPIs. Keep the inner instructions and
loaded addresses so the SDK can resolve the emitting program. The decoder
marks a receipt conclusive for absence only with complete logs and resolvable
inner programs. An incomplete receipt cannot hide a verified close elsewhere
in finalized history.

## Slippage protection is never invented

`minSharesOut` is **required** on this client, unlike Kamino's, where it is
optional. Veda's SDK refuses an implicit tolerance — `buildDeposit` throws
`SLIPPAGE_PROTECTION_REQUIRED` without either a floor or a bps tolerance — and
SDP passes that refusal through rather than papering over it with a default.
`slippageBps` appears nowhere in this package, and a source test asserts it.

Note the API only requires a floor in PRODUCTION; for Veda it is required in
every environment, which is why the refusal is a typed `INVALID_AMOUNT` raised
before any chain work.

## Amounts are checked against the MINT, not just parsed

The SDK takes atomic `bigint`s, so SDP owns the decimal→atoms conversion and the
only two options are refuse or round. `amounts.ts` (deliberately outside the
firewall, so it is unit-testable without loading the SDK) refuses any value
finer than its mint can represent and returns the canonical form the instruction
actually encodes — surfaced as `VedaInstructionPlan.accepted`, which is what the
ledger persists. The grammar is the shared `acceptTokenAmount`
(`@sdp/solana/amount`); `amounts.ts` maps its refusals to `SdpVedaError`.

Two bugs hide under rounding: a deposit of `1.0000009` on a six-decimal mint
would be RECORDED as 1.0000009 while 1.000000 moved, and a `minSharesOut` below
one atom would become `0` — a floor that reads as protection everywhere and
imposes none on chain.

The deposit mint's decimals are read from the MINT ACCOUNT (`mint.ts`), not from
`WELL_KNOWN_TOKEN_BY_MINT`: the number that decides how many atoms a decimal
becomes has to be the mint's own. No instruction can change them, so they are
read once per cache window (`VEDA_READ_CACHE_TTL_MS`).

## The vault asset is resolved by IDENTITY, and ambiguity is REFUSED

`EarnVaultDepositInput` and `EarnVaultPositionInput` carry no mint — the
catalogue row does, and the API compares the plan's/snapshot's identity against
it — so this package must arrive at the same asset the catalogue admitted. It
does that by applying the same predicate (`isVedaDepositMint(mint, cluster)`,
in `@sdp/types` precisely so both sides share one copy) to the same source: the
vault's own configured assets. The predicate is CLUSTER-EXACT mint membership,
never a symbol comparison — mainnet USDC and devnet USDC share a symbol but are
different mints, and matching by symbol would spend or value against an account
that does not exist on the chain in play.

Resolution deliberately IGNORES `allow_deposits`, because both money directions
share it and only one may consult that flag: a position read gated on it would
blank a holder's portfolio the moment Veda paused deposits — a READ consuming a
money-in gate, which ADR 0002 forbids. The DEPOSIT path re-checks the flag LIVE
on every build, from the resolved asset's own `AssetData` account in the build's
batched read, never from the cached asset mint, and refuses with
`DEPOSIT_REFUSED`, which the API maps to a 400 carrying the sentence. It decodes
the account with `@sdp/earn`'s layout, the bytes the catalogue reads the same
flag from, which `idl-layout.test.ts` pins to the IDL. An `AssetData` that is
gone or no longer this vault's asset refuses as the live listing would
(`UNSUPPORTED_VAULT`) and drops the cached mint.

Production PRIME vaults pin one asset per vault in the shared metadata. Both
the catalogue and builder apply that pin, including on position and exit reads
when deposits are paused. Other vaults still FAIL if more than one asset matches;
they need an explicit asset identity before admitting multiple deposit assets.

## Rent: the SDK hardcodes the owner as payer, so `rentPayer` is a payer SWAP

Veda's `buildDeposit`/`buildWithdraw`/`buildRequestWithdrawal` create associated token accounts
idempotently (owner's share account + vault's asset account on the way in,
owner's asset account on the way out) with the OWNER as funding payer — the
SDK's `DepositInput` carries no payer knob at all (0.1.0). Left alone
that re-creates the exact split `vault-sponsorship.ts` exists to prevent: Kora
sponsors the fee while a zero-SOL custody wallet still cannot make a first
deposit. Measured in smoky 2026-09-02 as `Custom:1` at instruction 0 — the
System program's "insufficient lamports" inside the share-ATA create.

`rentPayer` is therefore honored in `src/rent.ts` by swapping the funding
account (index 0) on the ATA program's `Create`/`CreateIdempotent`
instructions to the sponsor. One account changes; order and protected-group
adjacency are untouched, and `RecoverNested` is never rewritten (its index 0
is not a payer). The sponsor signs nothing new: it is
already the fee payer, and Solana dedupes account keys, so the paymaster's one
`signAsFeePayer` covers both roles.

A sponsored plan also DROPS the create of every account that already exists.
On chain that create is a no-op, but Kora charges the fee payer full rent for
each idempotent create it funds, against mainnet's 3,000,000-lamport
`max_allowed_lamports`. The two creates the SDK always emits put every
sponsored deposit and queue request over it, so Kora refused to sign them
(reproduced 2026-12-22, Kora v3.1.0 with prod's policy). Existence is one
batched read (`initializedAccounts`), sent only for a sponsored plan and beside
the rent read when there is one; an address that only holds lamports is still
created. Wallet-paid plans keep the SDK's creates, which cost the owner nothing.

The deposit build also reads the share ATA's existence (`src/accounts.ts`, from
the build's batched read) and reports `createsShareAccount`, so the API's
`share_ata_rent_funder` records the party that truly paid — which is what the
eventual exit refunds.

There is a SECOND rent the swap cannot reach (found on smoky 2026-09-02 right
after the swap shipped): the vault program itself lazily creates the
depositor's `AllowedUser` PDA inside the `deposit` instruction on a wallet's
first deposit into a vault, with the SIGNER hardcoded as the lamport source
(one signer in the account table, no payer knob, emitted even with compliance
mode off). `src/allowed-user.ts` therefore PREPENDS one System transfer of
exactly that account's rent-exempt minimum from `rentPayer` to the owner when
the plan is sponsored and the PDA does not exist yet; the program's create
consumes it in the same transaction, so the owner nets zero. The amount comes
from a live `getMinimumBalanceForRentExemption(57)` read, never a hardcoded
lamport figure: rent parameters are cluster state, and devnet's have already
moved once during this integration. The ABI facts behind it (the deposit
discriminator, `allowed_user` at account index 14, the 57-byte size) are
pinned to the committed IDL by `allowed-user.test.ts`, in the same falsifiable
style as `idl-layout.test.ts`.

Instant withdrawals deliberately skip the prefund: the withdraw instruction reads the
same PDA, but a wallet can only redeem shares it deposited, so the record
always exists by exit time.

The SDK creates the holder and queue asset token accounts idempotently.
For sponsored requests the sponsor pays the rent of the missing ones directly. The queue also
creates two accounts through its program, the 120-byte
request account every time and the 16-byte per-user nonce account on the first
request. `src/queue-rent.ts` recognizes the exact queue instruction
discriminators and committed account positions. A sponsored build reads both
live rent minima and pre-funds the owner with their sum before the request; it
never estimates rent or assumes the one-time account exists. The same helper
extracts the request PDA only from one unambiguous request instruction whose
program and signer match the expected queue and owner.

## Positions are read in base units, and the valuation may be absent

`getUserPosition` returns an exact atomic `bigint` for the share balance —
never a JSON `uiAmount`, which loses value above 2^53 base units.
The SDK's `unlockTimestamp` is carried to the Earn snapshot as an epoch-second
string (or null), and `withdrawableShares` is zero until that instant because
the Boring vault lock covers the holder's whole share account.

`tokenValue` comes from `previewWithdraw`, so the figure is the vault's own
accounting including its oracle and any withdraw premium, rather than
arithmetic this package invents on top of a raw exchange rate. That makes it a
REDEEMABLE value, which is the conservative one to show a holder. The valuation
is allowed to fail INDEPENDENTLY of the share read: a stale oracle or a disabled
withdrawal asset makes the VALUE unknown without making the HOLDING unknown, and
the caller renders "—" rather than a fabricated number. Both come from one
batched read, so a failed request fails the holding too; the independence is
about what the chain says, not the transport.

An empty reference list reads every vault SDP has CONFIGURED. Veda's SDK
publishes no vault discovery and there is nothing to discover: unlike Kamino's
permissionless registry, a Veda vault reaches SDP only by being named in
`VEDA_DEPLOYMENTS`.

## Every path reuses what does not change

The SDK validates all three programs in its constructor, re-reads vault state
inside every public method and follows every `getMultipleAccounts` with a
`getBlockTime`, so a client per call cost 22 requests per holding, 24 per
withdrawal-options read and 14 to 32 per deposit or exit quote and build. Every
read, quote and build therefore shares one SDK client per (cluster, endpoint,
commitment, deployment) (`sharedClient`; the finalized request reads get their
own), and the vault's share mint, share decimals, vault id and fronted asset
mint per (cluster, endpoint, vault), plus that mint's decimals, for
`VEDA_READ_CACHE_TTL_MS`. Only the deposit compatibility check
(`assertVedaVaultUsable`) keeps a client and a verdict cache of its own. Each
store first drops expired entries and caps the caches at 32 clients and 256
facts, so new endpoints and vaults never grow them unbounded. Failures are never
cached, and a client whose program validation rejects is evicted at once: the
SDK would otherwise keep that rejection for the client's lifetime. An asset
removed from a vault is therefore noticed up to one TTL late: reads show the
value unavailable, and quotes, exits and the queue fail on its live asset data,
meanwhile; a deposit refuses at once and drops the cached mint (its live
`AssetData` check). The cached share mint is re-checked on every position read,
at no RPC cost, against the share account the SDK derives from live vault
state; a mismatch drops the cached facts and re-reads the state. Builds and
quotes take the share mint and decimals from the SDK's own `getState`, served
from their batched read, so they never depend on the cache for either. The
vault id cannot drift: the SDK refuses a vault state that is not the program's
PDA for its own id.

That client's transport (`createVedaReadRpc`) shares identical in-flight reads
(joined only after the caller's read floor and under 2 s after the send, so a
stalled request never captures later reads) and reuses a slot's block time. It
shares only the methods the SDK's reads send (`getMultipleAccounts`,
`getAccountInfo`, `getProgramAccounts`, `getBlockTime`); a send, a simulation
or a blockhash always goes out on its own, which is what lets builds use it
too.
It sits BELOW `withRpcReadContext`, so a minimum-slot read never shares a
request with an unscoped one. The shared fills (client construction, static
facts) run outside every caller's `withMinimumRpcSlot` scope: they are static,
and one scoped caller's slot lag must not fail an unscoped caller that joined
the same fill. The holding and its value stay live, in the caller's scope, on
every read (devnet: 22 requests became 8 cold and 2 warm).

## Every operation reads each account once

Every `VedaVaultDirectClient` operation attempt runs in one scope
(`withRuntime` opens `withVedaOperationReads`, `rpc.ts`). The position read, the
deposit and exit quotes and builds, and each queue function (options, preview,
request build, cancel build, the request read) first read every account their
SDK calls will fetch in ONE `getMultipleAccounts` (`holdAccounts`), naming them
from the cached facts with the SDK's exported PDA helpers, then run the SDK
calls. Inside the scope the transport answers a
`getMultipleAccounts` from an answer the operation already holds when that
answer covers every address, under the same config, at a slot no older than the
request's `minContextSlot`: exactly what the narrower request would have
returned at that slot, and the one consistent snapshot the SDK's own
`minContextSlot: preflight.slot` re-read asks for. Before this, one request
build fetched the vault state 15 times and one instant-exit build 9 times.
Requests and answers are parsed with zod before anything is held, and the SDK's
`getState` identity (share mint, vault id) where it crosses into the cached
facts. SDP's own reads in a deposit build go through the scope too: its
`allowDeposits`, share-account and allowed-user checks (`fetchEncodedAccounts`,
the SDK's config) are answered from the batch.

Live still means live. The batched read runs in the caller's scope (read floor,
minimum slot) on every call, and held answers die with the operation, so nothing
value-bearing outlives it. Only plain `getMultipleAccounts` is held or served,
never a slice, an error or another method. A build's own quote runs inside the
build's operation and shares its read, and the API's failover re-attempt opens a
fresh scope. A function called outside the client (the Surfpool proof) has no
scope, so nothing is served and its batch is one extra request. An account the
SDK reads that the batch did not name (an oracle feed taken from live asset
data) is fetched on its own: an SDK upgrade that reads something new costs
requests, never correctness, and `sdk-rpc-budget.test.ts` shows it as a second
account list.

Devnet, 2026-10-26, warm, before → after: position read 5 → 2 (two concurrent
holders 6 → 3: their batches differ, their slot's block time is shared),
deposit quote 14 → 2, deposit build 27 → 2, sponsored first deposit 29 → 3 (one
live rent minimum), exit quote 18 → 2, exit build 32 → 2, withdrawal options
24 → 2, queued preview 22 → 2, request build 66 → 2, sponsored first request
68 → 4 (two live rent minima), request read 20 → 2, and a cancel build the SDK
refused at its deadline check, after its reads, 26 → 2. A deposit or exit quote
and a queued preview read the mint's decimals on the first call per window (+1).
Every call is two round trips, the batch and then its slot's block time, and
three for a sponsored first deposit or request, whose rent minima follow the
plan. A cold read (first per endpoint and TTL) costs 8: the program
validations, the facts fill and the asset listing come first by necessity.

## Many owners are read in one operation

`readVaultPositionsForOwners` opens one operation for every holding. Each
request (`readOwnerHoldings`) reads a chunk of owners' Token-2022 associated
share accounts and allowed-user records together with their vaults' quote
accounts (vault, asset data, both mints), so a holding's shares and its value
come from one answer. Each request runs in its own read scope
(`withOwnVedaOperationReads`), so a chunk's SDK calls are never answered from
another chunk's later slot. The SDK's own `getUserPosition` and `previewWithdraw`
then run per owner, answered from that held answer, so a snapshot carries
exactly the fields and conversion of `readVaultPositions`. It counts only the
associated share account; it never lists an owner's token accounts. Each
request is followed by the SDK's block time for its slot, shared when two
requests land on one slot, so one vault's owners cost two requests per 48.
Measured 2026-12-22, warm, through `verify:earn-owner-batch`: devnet Test
Vault, 20 owners, 26 requests per owner → 2; each mainnet PRIME vault, 2
owners, 3 → 2.

## Compliance approvals are not implemented

A Veda vault may run in compliance mode, where a deposit needs an Ed25519-signed
approval from Veda's compliance service placed immediately before the deposit
instruction. v1 does not implement that flow: the SDK's
`COMPLIANCE_APPROVAL_REQUIRED` maps to this package's error of the same name and
the build fails. Implementing it is a deliberate later decision — it needs a
credentialed call to a Veda service, which would also make this the first Veda
surface that is not purely on-chain.

The Ed25519 program is nonetheless in the cluster allowlist, so a future
approval-carrying plan is not rejected by the guard for the wrong reason.

## RPC reads are bounded

`rpc.ts` applies a 30-second deadline at the transport boundary shared with the
SDK, so vault, asset, oracle, mint and position reads cannot hold an API worker
forever. A deposit build fans out over several of those. The API additionally
injects its own absolute vault deadline through the client's operation runner.
That runner retries transient nested RPC failures on genesis-verified endpoints
within the same deadline, while explicit cluster pins stay isolated. Signing,
broadcast and reconciliation retain their separate recovery rules. An unreadable
vault preserves its cause and does not by itself establish a cluster mismatch.

Both clients re-send a read once, to the same URL, when its pooled socket died
before any response (`withReadSocketRetry`; never a send). It sits below the
de-duplication and the read context, so one re-send serves every consumer of a
shared read and keeps a scoped read's `minContextSlot`.

## Tests

`vitest run`, and **offline by default** — the repo rule is that package tests
touch no network.

`idl-layout.test.ts` earns its place: it recomputes `@sdp/earn`'s hand-written
`BoringVault` offset table from the committed IDL's own field order, and checks
the committed IDLs against the SDK's shipped copies AND their recorded SHA-256s.
`@sdp/earn` cannot do this itself — it may not depend on the SDK — so a silent
Veda ABI change would otherwise become a silently wrong share mint on a
customer's row. If Veda changes the ABI, this fails on the next `pnpm install`.

`sdk-rpc-budget.test.ts` pins requests, round trips and account lists through
the real SDK over devnet accounts recorded in `src/fixtures/`, each phase at its
own slot, with outputs equal to what the pre-change code returned from the same
bytes. `devnet-position-read.json`: one holder 8 cold and 2 warm, two
concurrent holders 9 and 3. `devnet-deposit-withdraw.json` (absent accounts
recorded as `null`): deposit quote 3 then 2, deposit build 2, sponsored
deposit 3 (was 2), sponsored first deposit 4 (was 3, same round trips), exit
quote 3 (first per window), exit build 2, sponsored exit build 3 (was 2).
`devnet-queued-withdrawal.json`: options 8 cold and 2 warm, preview 3 then 2,
request build 2, sponsored first request 5 (was 4, same round trips), finalized request read 9 cold and 2
warm. A change that adds a request fails it; change the pinned counts only with
the before/after stated. The sponsored first request also pins its compiled
size. The 1139-byte plan fits the 1232-byte packet with the 66-byte compact
binding. The full binding takes 151 bytes. See
`apps/sdp-api/src/routes/earn/CLAUDE.md`.

`sdk.smoke.test.ts` is an env-gated live-RPC diagnostic, skipped when unset. It takes its deployment from the environment
(rather than `VEDA_DEPLOYMENTS`) so it can exercise a candidate deployment
before it is committed. It proves candidate addresses can be reached and read;
it is not the committed value-moving lifecycle proof.

`sdk.surfpool.test.ts` is the isolated real-program value-moving proof used by
the Docker Surfpool runner. It clones the selected cluster into a local ledger
and runs independently for every configured vault (both PRIME vaults on mainnet),
deposits, waits through the share lock, requests an exit for all deposited shares,
proves shares reached queue escrow, proves early cancellation is refused, warps
past the deadline, cancels, and proves the shares and escrow balance return. It
also retains both transaction signatures, fetches their finalized receipts, and
requires production `parseVedaWithdrawalLifecycleEvents` to decode the matching
requested and cancelled events that the API reconciler trusts.

Run that proof through its container-only entrypoint:

```bash
VEDA_SURFPOOL_DEVNET_RPC_URL=https://api.devnet.solana.com \
scripts/kora-surfpool/e2e-veda.sh
```

```bash
VEDA_SMOKE_RPC_URL=https://api.devnet.solana.com \
VEDA_SMOKE_VAULT_PROGRAM=<address> VEDA_SMOKE_QUEUE_PROGRAM=<address> \
VEDA_SMOKE_HOOK_PROGRAM=<address> VEDA_SMOKE_VAULT=<vault-state address> \
VEDA_SMOKE_OWNER=<wallet address> \
pnpm --filter @sdp/veda test
```

Run both production vaults against an isolated mainnet fork (never a mainnet send):

```bash
VEDA_SURFPOOL_CLUSTER=mainnet-beta \
VEDA_SURFPOOL_MAINNET_RPC_URL=https://api.mainnet-beta.solana.com \
scripts/kora-surfpool/e2e-veda.sh
```

The proof checks each production vault's id, asset, share mint and queue-only
exit; deposits real fork tokens, requests an exit, checks escrow and finalized
events, refuses cancellation before the deadline, then cancels and proves the
shares return. Funding uses the mint's live token program (OUSD is Token-2022).
Only disposable wallet funding and clock control use cheatcodes. Veda's solver
fulfilment requires its private authority and is not simulated by rewriting
vault state; this suite proves the complete depositor request/cancel lifecycle.

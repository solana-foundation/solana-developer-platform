# @sdp/hastra

Execution adapter for Hastra PRIME on Solana. The catalogue half lives in
`@sdp/earn`; this package owns live state validation, raw v0.0.6 Anchor
instructions, positions, and both exit paths. By default the API offers only
the operator-completed par redemption. A deployment that opts into the Jupiter
DEX builder gets it as the instant route SDP prepares first (ADR 0013), with
par redemption one `route` away.

## Layout

`client.ts` holds `HastraVaultDirectClient` alone. The layers under it are
their own modules: `constants.ts` (program ids and limits), `addresses.ts`
(cluster config and PDAs), `codec.ts` (Anchor discriminators and little-endian
reads), `amounts.ts` (token and share arithmetic), `rpc.ts` (the JSON-RPC wire
and read caches), `state.ts` (account decoders and `readHastraState`),
`instructions.ts` (raw instruction builders), `issues.ts` (blocking-issue
checks) and `redemption.ts` (par request admission, request decoding and
lifecycle events). Import a symbol from the module that defines it: ADR 0010
bans re-exports, and the package's public surface is its `exports` map.

Addresses and instructions are `@solana/kit`; the package has no
`@solana/web3.js`. Kit derives PDAs asynchronously, so a derivation inside a
read yields before that read is sent. Where send order matters, derive first:
the par cancel passes `deriveHastraAddresses` output to `loadHastraState` so the
identity read still leaves before the request read (`addresses.test.ts` pins
the derived values to the web3.js-era ones).

## Pinned deployment

Use only `@sdp/types/hastra-programs`. Its program IDs and token mints are tied
to Hastra release v0.0.6 / source commit
`121e4cc600b976a97faa018359e00bda48113ec2`. Do not copy addresses into API
code or discover arbitrary Hastra pools.

Every build reads and validates the live program/config/mint/vault identities,
account discriminators, PDA bumps, token authorities, and six-decimal scales.
Hastra's programs are upgradeable, so a pinned program address alone is not a
sufficient execution boundary.

That validation is batched and never cached, and reads validate exactly as
builds do. The identity accounts (programs, configs, price, mints) go in one
`getMultipleAccounts` with the vault token accounts the configs named at the
last validated read. A vault the live config still names is used from that
response; any other is read in a second request, so a remembered address is
never trusted. A request only batches reads that failed with the same code
before: owner token accounts and the legacy ticket ride the identity request
on deposit, DEX and par builds (`PROGRAM_MISMATCH`); positions read their ATAs
(`POSITION_UNREADABLE`) and the poll its request PDA (`REQUEST_UNREADABLE`) in
their own request after the state; cancel reads the PDA and the owner's wYLDS
(`REQUEST_UNREADABLE`) beside the state read. Every account is still checked in
the original order, and the par build's reuse proof (finalized PDA, history,
and the recent-block window only when history exists) is sent only after the
state checks pass, one step at a time.
Rent-exempt minimums come from `getMinimumBalanceForRentExemption` where the
build uses them, kept 10 minutes per (cluster, endpoint digest, size) and never
on failure. `resetHastraReadCaches()` is the test seam for both memories.

Many owners are one read (`readVaultPositionsForOwners`): the validated state
once, then each owner's PRIME and wYLDS associated accounts, 50 owners per
`getMultipleAccounts` (`readOwnerHoldings`). It counts what the single read
counts, PRIME in the associated account and the wYLDS there not delegated to
an open request (`parIntermediate`), and a holding with neither reads as zero.
A failed owner request fails only its own holdings. A transient RPC answer keeps
its HTTP status or JSON-RPC code as the error's cause, so the API tries the next
endpoint. Mainnet, 2026-12-22
(`verify:earn-owner-batch`): the 20 largest PRIME holders went from 40
requests and 2.6 s to 2 requests and 0.4 s, every snapshot identical.

## Money movement

- Deposit is one transaction: USDC -> wYLDS (`vault-mint.deposit`) -> PRIME
  (`vault-stake.deposit`). v0.0.6 has no encoded minimum-share argument, so the
  builder refuses `minSharesOut` instead of claiming a fictional floor.
- The optional DEX withdrawal is one transaction: PRIME -> wYLDS
  (`vault-stake.redeem`) -> USDC (an API-admitted Jupiter ExactIn leg). It
  requires `minAmountOut` and proves Jupiter's encoded threshold covers it.
  `buildSwapLegWithFloor` (`@sdp/earn/swap-floor`) owns the shared proof and
  bounded retry; Hastra retains amount parsing, instruction checks and errors.
  The API advertises and builds it only when `EARN_HASTRA_DEX_EXIT_ENABLED` is
  truthy and `JUPITER_SWAP_API_KEY` is configured; the flag is off by default.
  Once on, it outranks par redemption as the instant route.
- Default par redemption is a separate capability: PRIME -> wYLDS followed by
  `vault-mint.request_redeem`. Hastra delegates, rather than burns, wYLDS at
  request time. An operator later burns it and pays USDC. There is no
  cancellation deadline and cancellation remains allowed while paused, but an
  SPL freeze can block the delegate revocation it needs. Only one request PDA
  exists per owner.
- A par request can instead redeem wYLDS the owner already holds
  (`intermediateAmount` instead of `shares`): `request_redeem` alone, gated only
  by vault-mint's pause and the redemption vault's freeze. Both sources run
  through `admitParRequest`, so the open-request refusal, the reuse cooldown,
  and the sponsor prefund cannot differ between them.

The often-cited $2,000 figure is an off-chain operator/CCTP batching threshold,
not a v0.0.6 per-request program constraint. Execution therefore exposes the
program's actual minimum: enough PRIME to produce one wYLDS atom. Hastra's 50
bps fee is an annual deduction from PRIME's earned rate, not a native-program
transaction fee; the separate 50 bps DEX tolerance is only a slippage bound.

## Important constraints

- Jupiter instructions enter only through `EarnSwapPort`, implemented by the
  API's reviewed Jupiter admission boundary. Never add a Jupiter HTTP client
  here. This package deliberately retains the builder regardless of rollout
  state; the API owns the default-off capability gate so deposits, position
  reads, and par-redemption operations remain available without a Jupiter key.
  The port's own failures (no route, outage) pass through unchanged, so the API
  answers them as its swap boundary does. `SWAP_UNAVAILABLE` names only a
  Jupiter answer this package cannot use, and the API answers it with a 503.
- Disabling the optional DEX lane stops new quotes and builds. It must not stop
  submission or reconciliation of an already admitted transaction: those
  durable movements remain atomic, and recovery must continue from their
  recorded signed bytes rather than rebuilding them.
- A reset `StakePriceConfig` can have no usable price or timestamp. Keep PRIME
  shares and withdrawable shares visible, but omit `tokenValue` until both
  return. A zero PRIME balance still has known zero value; independently held
  residual wYLDS keeps its own 1:1 value. Never turn an unavailable PRIME rate
  into a zero-valued holding.
- The PRIME/wYLDS rate comes from the validated `StakePriceConfig`;
  `vault-mint` is exact 1:1 while both `vault-stake` conversion directions
  floor integer division. Both composed exits fix their later wYLDS amount at
  build time while PRIME redemption recalculates output at execution.
  Each builder redeems into a fresh seeded classic-token account, transfers the
  exact snapshotted amount into the canonical wYLDS ATA, then closes the fresh
  account. A lower live output fails the transfer and a higher one fails the
  close, so neither direction can consume or strand unrelated canonical funds.
  The fresh account closes to the owner. When a sponsor funded it, the owner
  sends exactly that rent back to the sponsor in the next instruction: Kora
  reads a closed account's balance before signing a close that pays its fee
  payer, and an account created in the same transaction is not there yet
  (`AccountNotFound`). A historical share-account funder never receives rent
  paid for a new transient account.
  See `docs/earn/hastra-prime-inventory.md`.
- `RedemptionRequest` has no cycle nonce (still true of Hastra's main after
  v0.0.7). Before reusing its owner-derived PDA, prove it absent at finalized
  state (one read: Alpenglow finalizes in about a slot), then refuse while an
  authenticated vault-mint close sits in the 201 most recent finalized produced
  blocks, so every ordinary recent-blockhash action from the prior cycle has
  expired. `getBlocks` lists those blocks; the history scan stops at the oldest
  one's slot, so old or spammed history costs nothing. Ignore arbitrary or
  failed mentions of the PDA. Operator completions must not use durable nonces.
- Anyone can send lamports to the request PDA. A system-owned, empty account
  there is not a request (`openRequestAccount`): admission, cancel and the poll
  all read it as absent, and `request_redeem`'s Anchor `init` creates over it.
- Every exit burns PRIME for wYLDS out of the stake vault first, so positions
  cap `withdrawableShares` at what that vault can redeem now, and a PRIME-sourced
  par quote reports `HASTRA_STAKE_VAULT_SHORT` like the DEX quote does. Every PRIME
  quote and build asks `stakeVaultShortIssue` (`issues.ts`), so they can't drift.
- `request_redeem` hardcodes the owner as request-account rent payer and rent
  recipient — the program has no payer knob. Sponsored par requests therefore
  charge the builder-controlled creates (the transient redeem account, and an
  idempotent ATA only where the build read it as missing) to the `rentPayer`
  and pre-fund the owner with exactly the request account's rent, which the
  program's create consumes in the same transaction; the
  completion/cancellation refund still goes to the owner. Kora charges full
  rent for every fee-payer-funded `CreateIdempotent`, even a no-op, against
  mainnet's 3,000,000-lamport `max_allowed_lamports`, so two needless ATA
  creates put a par request over it.
- A composed PRIME-to-par request can fit an ordinary transaction but exceed an async
  custodian's reserved packet allowance. The current native plan has no lookup tables;
  the API must compact or refuse it before approval. The Fireblocks regression asserts
  definite refusal of that oversized shape, rather than claiming nonce-enabled compatibility.
  This does not remove instructions or relax the provider's nonce allowance.
- Cancellation is deliberately not pause- or oracle-gated. It releases an
  obligation and Hastra's program permits it while paused, but it can still
  fail when the wYLDS account is frozen and its delegate must be revoked.
- A cancel leaves wYLDS in the canonical ATA, and that wYLDS is still the
  PRIME position's money. `readVaultPositions` reports it as `parIntermediate`
  (balance minus whatever is delegated to the redeem authority, which an open
  request owns) and returns the position while it is non-zero even with no
  PRIME, so the API never closes or hides it.
- Lifecycle decoding accepts `Program data:` only while the pinned vault-mint
  program is the active invocation frame, derives the request PDA from the
  event owner, checks both mints, and uses finalized transaction `blockTime`.
- SDP supports only Hastra's verified mainnet token/config deployment.
  `sponsoredPrograms("devnet")` must remain empty until an explicit devnet
  deployment is verified and admitted.

## Verification

```sh
pnpm --filter @sdp/hastra typecheck
pnpm --filter @sdp/hastra test
pnpm --filter @sdp/hastra lint
```

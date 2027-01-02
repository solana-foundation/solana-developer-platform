# @sdp/jupiter-lend: agent notes

Vault-direct client for Jupiter Lend's USDT and USDC earn markets
(jlUSDT/jlUSDC), mainnet only.
It reads positions, quotes and builds unsigned plans through the pinned
`@jup-ag/lend` SDK; it never signs or submits. The RPC budget rule in
`packages/sdp-earn/CLAUDE.md` applies to every path here.

## Custody sponsorship

The owner authorizes Earn. The sponsor can fund the owner's associated
token account and pay the network fee. `sponsoredPrograms` includes the
Liquidity program called by Earn. Keep Liquidity out of the top-level plan
guard. The API owns swap admission and [rollout flags](../../docs/decisions/0002-earn-provider-pluggability.md#sponsorship-scope-and-exit-safety).

## One read Connection per RPC URL (`src/rpc.ts`)

`jupiterLendConnection(url)` keeps one web3.js Connection per URL (the 32 most
recently used) for reads, quotes and builds. Its fetch chain, outermost first:

- `withRpcReadContextFetch`: scoped reads carry and validate their minimum
  slot.
- `withJupiterLendReadSharing`: identical in-flight reads (`getAccountInfo`,
  `getMultipleAccounts`, `getProgramAccounts`, `getTokenAccountBalance`,
  `getTokenSupply`) share one request, keyed by the endpoint's hash (RPC URLs
  carry API keys) and any minimum slot. A caller joins only a request sent
  after its read floor (`packages/sdp-rpc/CLAUDE.md`, "Read floors") and less
  than 2 s ago (`JUPITER_LEND_SHARED_READ_JOIN_WINDOW_MS`), so a stalled request
  never captures later reads. Nothing is kept once a request settles; a request
  carrying a signal is never shared.
- `fetchWithReadSocketRetry`: one re-send when a pooled socket died, which
  serves every joiner.

429s keep web3.js's default retries (5 attempts, 500 ms doubling) for reads and
builds before an error reaches the vault failover runner. Do not set
`disableRetryOnRateLimit`: on a single-URL deployment one transient 429 would
fail an exit build outright.

## One batched market read (`src/market-state.ts`)

Quotes and holder reads price a market from one `getMultipleAccounts`: its
lending account, liquidity reserve, rewards model, share mint, Earn's supply
position and the Clock sysvar. Keep them in one request: a price needs every
one of them, and the cluster's clock, at the same slot.

- Each program account is checked for its program, discriminator, mints and
  decimals. The share mint and the clock are only checked for existence. A
  mismatch is `PROGRAM_MISMATCH`.
- Only a deposit checks the supply position it is credited to. A redemption
  never uses it, so nothing in it can close an exit.
- The admitted market identities live in `JUPITER_LEND_MARKETS` in
  `@sdp/types/jupiter-lend-programs`; USDC was checked against Jupiter's
  public `/lend/v1/earn/tokens` catalogue on 2026-12-07.

## Pinned mints

Builds hand the SDK `withPinnedMintOwners(connection)`: its reads of the USDT/USDC
and jlUSDT/jlUSDC mints are answered from constants (owner Tokenkeg; the SDK
reads only `owner`, pinned in `sdk-coupling.test.ts`). Every other read is live,
including the SDK's own ATA read, whose `.catch(() => null)` still decides the
idempotent ATA create. So an RPC failure on that read plans a create and can
report `createsShareAccount: true` for an existing account, as the SDK always
has.

## Position read

The receipt balance is decoded from the share ATA's `getAccountInfo` bytes
(a full-market read batches both ATAs through `getMultipleAccountsInfo`) and
accepts what `getTokenAccountBalance` reads there: an initialized or frozen
Tokenkeg receipt account, whatever its token owner (Tokenkeg lets an ATA's owner
be reassigned). A missing account is a confirmed zero; anything else is
unreadable, never zero. Concurrent reads share one in-flight withdrawal
liquidity request to lite-api, under the same read-floor and 2 s join-window
rules.

## Amount limits and rounding

The admitted markets charge no fee on a direct deposit or redemption.
Return `providerFee: "0"` only on successful quotes. The [deposit] and
[redemption] programs round the conversion. Interest fees affect the rate.
Recheck both paths before admitting another market or changing the program.

[deposit]: https://github.com/Instadapp/fluid-solana-programs/blob/626b177f235224bc5d074d39439cd2558f542886/programs/lending/src/utils/deposit.rs#L53-L102
[redemption]: https://github.com/Instadapp/fluid-solana-programs/blob/626b177f235224bc5d074d39439cd2558f542886/programs/lending/src/utils/withdraw.rs#L34-L108

The [Jupiter programs][programs] check at least 10 underlying atoms on deposits
and redemption payouts. For USDC and USDT this is 0.00001 tokens. A share
count alone cannot establish that a redemption meets the minimum.

`src/exchange-price.ts` ports the programs' price math in `bigint`, exact to the
last digit. Never price from the SDK's `getLendingTokenDetails`: it skips the
interest since the reserve's last update, counts rewards 100 times too low and
rounds both rates to six digits. About half its quotes were above what the
programs mint or pay.

The share price grows every second and never falls. A transaction SDP sends can
land for up to `LANDING_SECONDS` (140 s) after its quote: 20 s to prepare it,
then its blockhash's 150 blocks at up to 800 ms each. They took about 220 ms on
mainnet in December 2026. Over that window:

- A deposit mints the fewest shares at the end. Quote that, less the most its
  two floors can take: Jupiter floors the deposit to raw supply units, then
  floors those back to credited assets. The quote is the caller's minimum at 0%
  tolerance, so it must never exceed the mint. This costs 0.002 to 0.004 bps.
  Never shorten the window or lower the minimum to save it.
- A redemption pays the least at the start. Quote that. The payout minimum and
  the liquidity check use the end, the most it can pay, which can leave a small
  amount of liquidity unused. `minimumRemainingShares` uses the start and rounds
  up.
- Max is read long before it is quoted, so it looks `MAX_READ_SECONDS` (10
  minutes) further ahead. Priced at the window's end, it would be refused a
  second later whenever liquidity is what limits it. The extra time costs about
  0.01 bps of that liquidity.

A rise in the market's rate during the window, or a custody provider that
executes after it, can still make a deposit mint less than quoted. The on-chain
instruction then refuses it if that is below the caller's exact minimum.

Both admitted markets use interest-bearing supply. The reserve cap of
`2^60 - 1` underlying atoms applies to total scaled supply before rounding.
The exact-amount builders reject Jupiter's `u64::MAX` full-balance sentinel.

Jupiter redeployed the programs on 2026-10-06 without newer public source, and
the deployed Liquidity program differs from it in one step (`liquidityPriceAt`).
After another upgrade, check the port again: put live account bytes on a
Surfpool mainnet fork, simulate a deposit and a redemption, and compare the
prices they log (`LogUpdateRates`, `LogOperate`) with `exchangePricesAt`.
`exchange-price.fixtures.ts` and `fixtures/mainnet-markets.json` were recorded
that way.

[programs]: https://github.com/Instadapp/fluid-solana-programs/tree/626b177f235224bc5d074d39439cd2558f542886/programs

## Request budget (pinned in `sdk-coupling.test.ts`)

| Operation                       | Before          | Now            |
| ------------------------------- | --------------- | -------------- |
| Holder read                     | 13 RPC + 1 REST | 2 RPC + 1 REST |
| Three holders read together     | 39 + 3          | 4 + 1          |
| Deposit quote, withdrawal quote | 6, 6 + 1        | 1, 1 + 1       |
| Deposit build, withdrawal build | 3 each          | 1 each         |

A holder read is the share account, then the batched market read. Full-market
discovery reads both ATAs in one batched request and adds one request per held
market; concurrent markets share the same in-flight REST catalogue response
while retaining separate rates, balances and liquidity.

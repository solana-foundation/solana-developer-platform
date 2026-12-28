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

- `withTransientRpcErrorsFetch`: a transient answer throws an error that keeps
  its HTTP status or JSON-RPC code, which web3.js drops, so the vault failover
  runner tries the next endpoint. `JupiterLendConnection.getAccountInfo` keeps it
  as the cause, where web3.js would rethrow it as text.
- `withRpcReadContextFetch`: scoped reads carry and validate their minimum
  slot.
- `withRateLimitRetry`: a 429 is sent again up to four times. Below the read
  context, so a retried 429 never fails a minimum-slot read.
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

429s keep web3.js's schedule (5 attempts, 500 ms doubling) for reads and builds
before an error reaches the vault failover runner. `withRateLimitRetry` owns it,
so `disableRetryOnRateLimit` is set to stop web3.js retrying on top. Do not remove
the retries: on a single-URL deployment one transient 429 would fail an exit build
outright.

## The getProgramAccounts shim

`getLendingTokenDetails` finds the lending account with `getProgramAccounts`
on the lending program, filtered by memcmp@0 `PiDuNSLmEPr` (the discriminator)
and memcmp@40 the admitted receipt mint. `JupiterLendConnection` answers exactly
that query (no other config keys) with one `getAccountInfo` of the market's PDA
[lending, asset, receipt], checked against owner, discriminator and fTokenMint.
Any mismatch runs the real scan.

- Premise: only that market's PDA can match. `init_lending` creates every lending
  account at [lending, mint, f_token_mint], and each receipt mint is itself the PDA
  [f_token_mint, asset].
- The admitted market identities live in `JUPITER_LEND_MARKETS` in
  `@sdp/types/jupiter-lend-programs`; USDC was checked against Jupiter's
  public `/lend/v1/earn/tokens` catalogue on 2026-12-07.
- Not yet observed on mainnet. Before launch, run the shim's exact query once,
  read-only, for every admitted market and confirm each returns exactly its
  own PDA above.
- `sdk-coupling.test.ts` pins the SDK's query; an SDK bump that changes it
  falls back to the scan.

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

`readVaultPositionsForOwners` reads every holding's associated share account
through `getMultipleAccountsInfo` (100 accounts a request) and counts only that
account, decoded as above. A market's rate and withdrawal liquidity are read
once per reference, the first time a holding of it has shares. Measured on
mainnet on 2026-12-22 for the 20 largest holders of each market: 53 and 46 RPC
requests read per owner, 6 and 7 read together (1 `getMultipleAccounts` plus the
market's 5 or 6 reads), and one catalogue call per market instead of one per
holder.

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

The SDK rounds the exchange price and its reciprocal to the market's token
precision. Use the highest 12-decimal price consistent with both rates and
floor the payout as Jupiter does. Reject a payout below the minimum only if
even that payout falls short. The liquidity check and Max both require room
for that payout. This can leave a small amount of liquidity unused.

For `minimumRemainingShares`, use the lowest price consistent with both
rates. Round the shares needed for ten underlying atoms up. This warns
about a remainder that might fall short while still allowing an exit that
could succeed. Rates and liquidity can change before execution. The on-chain
instruction checks the caller's exact minimum against the actual payout.

For deposits, `withDepositAccounts` batches the lending, liquidity reserve,
supply position and rewards accounts for one quote. Both admitted markets
use interest-bearing supply. Jupiter floors the deposit to raw supply units
and floors those back to credited assets before minting shares. The reserve
cap of `2^60 - 1` underlying atoms applies to total scaled supply before
rounding. Prices continue accruing through execution, so quotes are estimates.
The exact-amount builders reject Jupiter's `u64::MAX` full-balance sentinel.

[programs]: https://github.com/Instadapp/fluid-solana-programs/tree/626b177f235224bc5d074d39439cd2558f542886/programs

## Request budget (pinned in `sdk-coupling.test.ts`)

| Operation                       | Before          | Now            |
| ------------------------------- | --------------- | -------------- |
| Holder read                     | 13 RPC + 1 REST | 7 RPC + 1 REST |
| Three holders read together     | 39 + 3          | 9 + 1          |
| Deposit quote, withdrawal quote | 6, 6 + 1        | 2, 6 + 1       |
| Deposit build, withdrawal build | 3 each          | 1 each         |

Adding USDC preserves the per-market counts and sequential RPC rounds above;
the SDK lookup-query and PDA-parity pins run against both markets. Full-market
discovery reads both ATAs in one batched request; concurrent markets share the
same in-flight REST catalogue response while retaining separate rates, balances
and liquidity.

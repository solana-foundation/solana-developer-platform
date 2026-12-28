# @sdp/ondo — agent notes

Swap-plan **instruction building** for Ondo's USDY on Solana, plus the live
position read. It builds unsigned plans and reads chain state; it never signs,
never submits, never touches a database, and holds no credential. The API
coordinates submission and signing: external owners sign with their wallet;
Treasury uses the organization's configured custody provider.

Ondo is currently off the Earn shelf (`EARN_SHELF`, `packages/sdp-types/src/earn-shelf.ts`).
Discovery and new deposits are disabled; catalogue ingestion, live holdings and
existing-position withdrawals keep this registered adapter. Do not remove the
adapter or its Jupiter credential to pause new exposure.

Read `packages/sdp-earn/CLAUDE.md` for the catalogue side and ADR 0002 for the
pluggability invariants. `packages/sdp-kamino` and `packages/sdp-veda` are the
precedents this package mirrors; the differences are the interesting part.

## There is no vault program — the "vault" is the open market

USDY on Solana is a plain SPL token (6 decimals, mainnet only) whose per-token
price accrues Treasury yield. So:

- **Deposit** = Jupiter-routed ExactIn swap USDC→USDY, signed by the owner.
- **Position** = the owner's USDY token balance. Share mint == the instrument.
- **Exit** = the reverse swap (`liquidityTerm: instant`), subject to liquidity
  and an unfrozen owner ATA. Auxiliary accounts need consolidation first.
- **Exchange rate** = the live market price, which is why BOTH builders require
  an explicit slippage floor and both quote capabilities exist to derive one.

**The primary mint/redeem facility is deliberately not used** (PRO-1803): it
needs Ondo onboarding, and Ondo's docs list its on-chain entry point
(`USDY_InstantManager`) on Ethereum, BNB Chain and Tempo, not Solana. Using the
secondary market instead is what makes this
provider keyless. Ondo's credentialed GM API (`api.gm.ondo.finance`, staging
`api.gm-staging.ondo.finance` — staging also runs ON MAINNET with different
mints) remains available for a later live-metrics capability or a large-size
redemption backstop; both need Ondo onboarding (API key + KYC + allowlisting).

Do not cite a primary-mint lockup duration or the $100,000 early-redemption
threshold: Ondo's docs state neither (re-checked 2026-10-15). Both came from a
USDY FAQ Ondo has since retired; `docs/earn/ondo-catalogue-inventory.md` has
the record.

## The rate comes from Ondo's public assets API, keyless (PRO-1833)

Decided 2026-09-15 with Ondo. `@sdp/earn` (`providers/ondo/usdy-rate.ts`)
reads `GET https://ondo.finance/api/v1/assets` — the endpoint Ondo pointed SDP
at for the current USDY APY (`/assets/history` has the daily series) — and
writes the `usdy` entry's `apy` (a percent) as a six-place decimal fraction,
truncated, plus its Solana `tvlUsd`, in the HOURLY catalogue sync. Ondo sets
the rate monthly, so the five-minute metrics pass would buy nothing.

Two things that look like the source and are not:

- **The credentialed GM API** (`api.gm.ondo.finance`, `x-api-key`) is the Ondo
  STOCKS API: 452 tokenized equities/ETFs, no USDY, no yield field (verified
  with a key 2026-09-15). The `ONDO_API_KEY` in Doppler `dev_personal` is for
  that API and nothing here reads it. No `ONDO_API_KEY` env plumbing exists.
- **Ondo's `RWADynamicOracle` on Ethereum** publishes the same rate as a daily
  multiplier. Ondo offered to deploy a Solana equivalent once there are users;
  that would make the read on-chain, but nothing here depends on it.

Credential path: none. An unreachable or malformed read fails the Ondo pass
(rows keep their last figures, the outage is logged) rather than nulling the
rate.

## No chain SDK, no Jupiter client — the swap seam is INJECTED

This package's dependencies are `@sdp/earn`, `@sdp/rpc`, `@sdp/solana`, `@sdp/types` and
nothing else. Executable instructions come through `EarnSwapPort`
(`@sdp/earn/types`), implemented by the API over its reviewed Jupiter trust
boundary (`apps/sdp-api/src/services/earn/jupiter-swap.service.ts`: pinned
aggregator/ATA programs, no signer but the owner, encoded amounts matching the
request). **Never re-implement instruction admission here** — a second owner of
that boundary is how the two drift. The port is resolved per request (like the
proven-RPC resolver) because the Jupiter key is request-environment state.

What this package adds on top of an admitted leg is exactly one instruction it
builds itself: the `SetComputeUnitLimit` (`ONDO_SWAP_COMPUTE_UNIT_LIMIT`)
prepended to every plan, because a Jupiter route routinely exceeds the default
budget and this builder has no simulation seam to derive a tighter one.
When the API composes a swap-funded deposit, `withComputeUnitLimit` replaces
provider limits with one limit for the complete plan. Appending a second
`SetComputeUnitLimit` makes the transaction invalid.

## The floor is proven, not encoded

Jupiter encodes a quote plus a tolerance, never an arbitrary floor. The shared
`buildSwapLegWithFloor` helper (`@sdp/earn/swap-floor`) derives tolerance from
the live quote and approved floor, then verifies the built leg's threshold.
It retries once at zero tolerance. Ondo retains mint/amount parsing and maps
refusal to `DEPOSIT_REFUSED`/`WITHDRAW_REFUSED`. The normal path remains one
quote and one build; retry adds one build and no Solana RPC.

`accepted` reports the caller's floor: the encoded threshold is at or above
it, so the ledger claim stays conservative and exact against the API's policy
check (`requireAcceptedPlan` demands equality with the approved request).

`minSharesOut`/`minAmountOut` are refused-if-absent (Veda's rule): a floor
nobody chose is the appearance of protection. Amounts are refused, never
rounded, at the pair's 6-decimal scale (`canonicalAmount`, over the shared
`acceptTokenAmount` grammar).

## Positions are read in base units, and the valuation may be absent

Balances sum the exact raw `amount` integer strings from
validated, distinct USDY accounts returned by `getTokenAccountsByOwner`, never
`uiAmount` (lossy above 2^53). The valuation
comes from the EXIT quote (what the market would actually pay), and may fail
independently of the balance read: a quote outage makes the VALUE unknown, not
the HOLDING. `withdrawableShares` includes only the unfrozen owner ATA that
Jupiter can actually spend; frozen and non-associated accounts remain in
`shares`. Reads verify the SPL program, token owner, mint, initialized/frozen
state, six-decimal scale and u64 bounds. A malformed account fails the whole
read, never reports a partial balance. Rent detection checks the exact ATA.
Quotes use Metis only, matching the API's `/build` execution path.

These checks protect owner USDC/USDY amounts and movement accounting without
changing signer authority: custody stays tenant-scoped and external owners sign
the exact built message. Malformed responses fail closed, but plausible false
RPC data can still misstate holdings or settlement. Jupiter/program compromise
or issuer action can lose or freeze funds; an output floor limits slippage, not
those risks. Missing transaction history is not independent proof of absence.

`readVaultPositionsForOwners` sends one `getMultipleAccounts` (jsonParsed) per
100 owners for their USDY associated token accounts and never lists token
accounts, so it counts only the associated account: `shares` is its balance,
frozen or not, and `withdrawableShares` the same balance unless frozen. A
missing account is zero; so is an address the Token program does not own, and
a valid token account whose token owner was reassigned, as the single read
would list neither. A token account that fails its checks is unreadable. The
exit quote stays one per owner with a balance, eight at a time across the whole
read. Quotes share 8 seconds of the caller's 20-second budget
(`OWNER_QUOTE_BUDGET_MS`): once that is spent, the remaining holdings answer
with their balances and no value. Measured 2026-12-28 on 59 mainnet holders:
59 `getTokenAccountsByOwner` per-owner reads became 1 `getMultipleAccounts`.

Rent: deposits fund the USDY ATA from the owner (Jupiter's setup
creates charge the taker), so a foreign `rentPayer` is refused; exits close
nothing, so `rentRefundTo` is accepted and unused.

## Owner-funded swaps

`sponsoredPrograms` returns `[ComputeBudget, ATA, Jupiter]` on mainnet for the
allowlist assertions and an empty set on devnet, where Ondo has no deployment.
Ondo swaps use the wallet as payer. Enabling sponsored funding swaps for
other providers leaves Ondo wallet-paid.

## Tests

`vitest run`, offline by default. `sdk.smoke.test.ts` is the env-gated
exception — run it against a surfpool surfnet forking MAINNET (the only place
USDY exists):

```bash
ONDO_SMOKE_RPC_URL=http://127.0.0.1:8899 ONDO_SMOKE_SIGNER=<64 hex chars> pnpm --filter @sdp/ondo test
```

Fund the signer with SOL and USDC via surfpool's cheatcodes first. It proves
the full round trip — quote → floor → build → simulate → land → position read →
full exit — through real Orca/Manifest liquidity with no mainnet money at risk
(measured round-trip cost ~0.31% on $100, 2026-09-02). The smoke test's swap
port speaks Jupiter's keyless lite API, so it does not exercise the API's
instruction admission; that boundary has its own suite.

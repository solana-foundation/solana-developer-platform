# Solana Foundation programs for swap-funded Earn deposits

Reviewed on 2026-12-18. Scope covers repositories in the Solana Foundation
GitHub organization. The question is whether a deployed program can measure
the USDC received from Jupiter and use that amount in a Kamino KVault deposit
in the same transaction, while preserving existing USDC and enforcing minimum
shares. **I found no ready-to-use Foundation program for that flow.**

[SDP sizes the deposit from Jupiter's minimum output](../../apps/sdp-api/src/services/earn/vault-wallet.service.ts).
For USDT-funded USDC deposits the [refund builder](../../apps/sdp-api/src/services/earn/jupiter-ledger-refund.ts)
reserves two USDC base units below that minimum. After the vault deposit,
Jupiter swaps the remaining increase in USDC back to USDT. Lighthouse checks
the opening balance, caps the amount exposed to the return swap and verifies
the original balance at the end. A balance change before execution invalidates
the prepared transaction.

Run `pnpm --filter @sdp/api verify:earn-swap:refund` with `JUPITER_SWAP_API_KEY`
and `EARN_SWAP_FORK_RPC_URL` set to a local Surfpool mainnet fork. The script
simulates unsigned transactions and verifies both the cap and stale balance
refusals. It never broadcasts.

The [Kamino builder](../../packages/sdp-kamino/src/sdk.ts#L608-L633) encodes the
amount and optional share floor before the swap executes. KVault can debit less
than its maximum. The [receipt reader](../../packages/sdp-kamino/src/deposit-receipt.ts#L267-L283)
records the actual debit and shares minted.

## DvP can settle a fixed quote

[DvP](https://github.com/solana-foundation/dvp/blob/898c88105dfdf2ecc87bf7aef9abb5567b539d52/README.md#L11-L17)
is the closest match when a counterparty agrees to an exact price in advance.
[Creation stores both amounts](https://github.com/solana-foundation/dvp/blob/898c88105dfdf2ecc87bf7aef9abb5567b539d52/program/src/processor/create_dvp.rs#L181-L196).
[Settlement checks the authority's signature](https://github.com/solana-foundation/dvp/blob/898c88105dfdf2ecc87bf7aef9abb5567b539d52/program/src/processor/settle_dvp.rs#L89-L100),
[checks funding, sends the agreed amounts and refunds surplus](https://github.com/solana-foundation/dvp/blob/898c88105dfdf2ecc87bf7aef9abb5567b539d52/program/src/processor/settle_dvp.rs#L218-L307).
The [documented mainnet address](https://github.com/solana-foundation/dvp/blob/898c88105dfdf2ecc87bf7aef9abb5567b539d52/README.md#L207-L212)
was executable at finalized slot 482686443.

For example, a counterparty could commit 999 USDC for 1,000 USDT. Once both
legs are funded, the settlement authority and wallet owner could sign one
transaction containing settlement into the owner's USDC account followed by
a KVault deposit capped at 999 USDC. This is a design option, untested here.
If the deposit fails, settlement rolls back with it. Funding made in earlier
transactions stays in escrow until settlement or recovery. The integration
would need a quote provider, funding and cancellation handling. DvP supplies
no liquidity and forwards no variable Jupiter fill.

## Foundation code that could help

- **Pipedream** (archived, internal) contains the closest implementation.
  Its [Jupiter spot adapter](https://github.com/solana-foundation/pipedream/blob/1583c1c132bc13909abba437e919c068eaf8193a/programs/pipedream-jupiter-spot-adapter/src/lib.rs#L379-L469)
  isolates swap proceeds in an empty staging account, moves the received
  amount and checks the balance increase against a minimum. Its
  [rebalance processor](https://github.com/solana-foundation/pipedream/blob/1583c1c132bc13909abba437e919c068eaf8193a/programs/pipedream-program/src/processor/rebalance.rs#L278-L337)
  passes a specified action amount. The [provider matrix](https://github.com/solana-foundation/pipedream/blob/1583c1c132bc13909abba437e919c068eaf8193a/README.md#L19-L25)
  limits execution to Kamino direct reserves and lists lending vaults for discovery only.
- **[Escrow](https://github.com/solana-foundation/escrow/blob/52bea2b19ce8b3798884aa11c846b9aae7e36207/README.md#L13-L38)**
  documents a devnet deployment. Its [deposit](https://github.com/solana-foundation/escrow/blob/52bea2b19ce8b3798884aa11c846b9aae7e36207/program/src/instructions/deposit/processor.rs#L83-L124)
  transfers a specified amount. Hooks call a separate program which would
  still need to implement the balance calculation and KVault call.
- **[Vault](https://github.com/solana-foundation/vault/blob/0a7c4883e05ea904fd41ac22f944e8affde1cd43/README.md#L15-L33)**
  is a devnet reference implementation for asynchronous subscriptions.
  A vault authority settles queued requests after a valuation update.
- **[Solana Earn](https://github.com/solana-foundation/solana-earn/blob/6ece5f892858193b808231d4eccf45f54d826d6b/packages/swaps/README.md)**
  defines a swap adapter interface. Its [implementation status](https://github.com/solana-foundation/solana-earn/blob/6ece5f892858193b808231d4eccf45f54d826d6b/README.md#L1-L8)
  places provider implementations in SDP.

## Recommendation

If Jupiter remains the liquidity source, use Pipedream as a reference for a
narrow Foundation-owned program. Measure the increase in the owner's USDC
account, cap the KVault call at that increase, enforce minimum shares, then
reject a lower ending balance or a remainder above the agreed rounding limit.
A KVault call nested inside another program would also require changing
[SDP's top-level receipt lookup](../../packages/sdp-kamino/src/deposit-receipt.ts#L225-L235)
and [exposure checks](../../apps/sdp-api/src/services/earn/vault-wallet.service.ts#L471-L480)
to cover the actual deposit. Use DvP only for a separately arranged fixed-price trade.

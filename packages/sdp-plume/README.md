# Plume Earn execution

Plume is a `vault_direct` RWA provider for Treasury Solutions and Embedded Yield.
The catalogue lives in `@sdp/earn`; this package owns Solana transaction admission,
position reads, standard and instant redemption, and provider delivery
observation. Neither package needs a Plume API key.

## Deployment and rollout

The pinned deployment registry in `@sdp/types/plume-programs` holds the mainnet
nOPAL and nBND identities. The Dec 11 nBND verification matched Plume's guide
against the Solana mainnet mint, OFT store, escrow and lookup table. Sandbox
browsing uses the existing mainnet mirror. Earn shelf admission requires reviewed
eligibility terms, at least $10M in provider-reported TVL, and a live deposit and
withdrawal with verified Solana settlement.

The API must already have its normal mainnet RPC, custody and optional sponsorship
configuration. Plume's Predicate v2 attestation checks happen in the mint builder;
a 403 is a wallet eligibility refusal, not an API-key setup request. Live testing
requires a Plume-approved wallet, USDC and network fees, through an authorized
staging/canary workflow. Do not use a laptop to exercise production APIs.

## Flows

- A sponsored first mint needs the owner's share token account to exist: the
  mint builder refuses one without it (`DEPOSIT_REFUSED`). SDP builds no
  separate share-account setup, so it never sponsors a first mint.
- Mint uses the provider's VersionedTransaction unchanged. Its keeper and ephemeral
  CCTP signatures are verified and preserved. Neither its blockhash, payer nor
  instructions can be rewritten; fund USDC separately instead of composing a swap.
- Standard redemption is an asynchronous request. Instant redemption uses the
  available instant liquidity path but still crosses chains. Neither is an atomic
  payout and neither requires a later user-signed claim transaction.
- SDP neither builds nor tracks Plume cancellations. Plume's own cancellation,
  an update to zero through the original composer, changes the aggregate
  pending request for that wallet and vault, so it can affect several requests.
- Source finality leaves the economic obligation open. Provider status supplies a
  candidate destination signature; SDP independently reads that finalized Solana
  transaction, verifies the bridge program/accounts and the exact owner/mint token
  credit, and records a unique receipt. Indexing 404s remain pending. Provider
  errors, missing history and unavailable RPC never become fabricated completion.

## Admission and operational limits

All amounts use exact mint-scale integers. Mint and instant API requests are
bounded by JavaScript's safe integer range because those API fields are numeric;
standard requests use decimal integer strings. OFT dust is rejected. Plume cannot
enforce SDP output floors across chains, so minimum output fields are refused.
SDP admits CCTP fees up to 1% of input and OFT native fees up to 0.1 SOL. These are
local admission ceilings, not provider fee quotes. Unexpected instruction layouts
fail closed and require investigation before changing the pinned admission rules.

No SDK initializes a raw signer, RPC endpoint or sponsor. Execution uses the
project cluster scope and the shared custody/sponsorship waists. New provider
commands claim a durable row before building or signing. Uncertain sends retry
only the original signed bytes. Cancellation receipts record zero USDC payout and
reopen the share position.

## RPC budget

The catalogue fetches one snapshot per vault. Registering nBND takes the Plume
catalogue from one request to two in parallel. A position read batches both
vaults in one `getMultipleAccounts` request with nine cold or six warm accounts,
up from five cold or three warm with nOPAL alone. One parallel price read per
vault supplies its value. A single-vault position read or build still uses one
account batch of five cold or three warm accounts. Mint identities stay cached
for five minutes. Concurrent identical proofs share a batch and each later
operation reads fresh holdings. Transaction admission uses one latest-blockhash
read plus one validity read, and at most one pinned lookup-table read per minute.
The shared simulation consumes these admitted lookup tables without reading them
again for pre-signed mints. A destination receipt costs one finalized transaction
read only when provider status supplies a candidate signature. Failed static reads
are never cached.

A position read across many wallets (`readVaultPositionsForOwners`) reads each
vault's OFT store, escrow and uncached mints in the same `getMultipleAccounts`
as the wallets' associated share accounts, up to 100 accounts per request, and
fetches each vault's price once. A read that needs several requests carries the
vault's proof accounts in each. It counts only the associated share account, as
the single read does. Measured on mainnet on 2026-12-28: 20 nOPAL holders took
20 account reads one by one and 1 batched; 9 nBND holders took 9 and 1. The
single read also sends one price request per
wallet and vault; the batched read sends one per vault.

## Source references

- [Plume nOPAL Solana integration](https://app.plume.org/docs/developers/integration-guides/nopal#solana-integration)
- [Plume nBND Solana integration](https://app.plume.org/docs/developers/integration-guides/nbnd#solana-integration)
- [Circle pinned CCTP v2 IDL](https://raw.githubusercontent.com/circlefin/solana-cctp-contracts/ec16e95d28ee47f7832df4203ae07b5981d146fc/examples/target/idl/token_messenger_minter_v2.json)
- [LayerZero OFT 3.0.159 serializer](https://app.unpkg.com/@layerzerolabs/oft-v2-solana-sdk@3.0.159/files/src/generated/oft302/instructions/send.ts)

The nOPAL standard redemption builder uses `/solana/nest/async-redeem/build-tx`.
The nBND guide specifies `/solana/nest/async-redeem/request/build-tx`. Both send
the raw share amount as a string through the V1 redemption composer. Each build
makes one provider request. Verify the pinned route, ABI fixtures, fees, rent,
keeper signatures and status payloads before enabling the provider.

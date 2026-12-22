# @sdp/wisdomtree — agent notes

Kit-native instruction building for WisdomTree Connect's tokenized funds on
Solana, live position reads and order-settlement observations. It builds
unsigned plans and reads chain/provider state; it never signs, submits or
touches a database. Signing and submission belong to the API. The Connect REST
client (OAuth, products, on-receipt wallets, customer approval and order
lookup) lives in `@sdp/earn/providers/wisdomtree/connect`; this package adds
instruction building and source-correlated settlement candidates.

Read `packages/sdp-earn/CLAUDE.md` for the catalogue side and ADR 0002 for the
pluggability invariants. `@sdp/kamino` is the structural precedent; the notes
below cover only what is DIFFERENT here.

## There is no vault — a "deposit" is a primary-market order's on-chain leg

A WisdomTree fund is a Token-2022 MINT (the docs' registry mislabels the mint
accounts "Program" — decode them, don't trust the table). Money moves like
this:

- **Subscription (money in):** TransferChecked of USDC from the owner to
  WisdomTree's _on-receipt Purchase wallet_, resolved from the Connect API at
  build time. Receiving USDC from a KYC-registered wallet is what opens the
  order; fund tokens settle back to the owner AFTER NAV strike, outside the
  transaction. The plan therefore also creates the owner's fund-token ATA when
  measured absent (that is the `createsShareAccount` the ledger records).
- **Redemption (money out):** TransferChecked of fund tokens to the
  _on-receipt Sale wallet_; USDC settles back later. No account is ever closed
  — `rentRefundTo` is accepted and unused.

Consequences that differ from Kamino:

- **`minSharesOut` is refused, never ignored.** Settlement happens at a NAV
  struck after the transfer lands; no instruction can encode a share floor.
- **A confirmed movement is not a settled order.** When Solana finalizes the
  payment or share leg, the sweep keeps the movement `confirmed` and records
  chain finality as its own fact (`chain_finalized_at`), which takes the row
  off the chain queue; the operation reads `settling`. Fund tokens (or
  redemption USDC) arrive later through WisdomTree's transfer agent, so that
  chain fact never closes the position, schedules payout repair or recognizes
  earnings. `readProviderSettlement` reads Connect's order by the recorded
  source hash. Only a matching `Settled` order supplies a destination candidate;
  the shared reconciler verifies finalized delivery before moving the row to
  `finalized`. Position reads still surface assets from live chain state.

The on-receipt address is resolved live before review and becomes immutable
signed terms. Before launch, confirm with the issuer that it remains valid for
the complete recent-blockhash signing window; the API exposes no reservation,
version or old-address grace guarantee. Never change a recipient after review.
The shared worker rechecks deposit eligibility before broadcast, including after
custody approval, without gating exits or settlement reads.

## Shared order settlement

`readProviderSettlement` uses the shared `EarnProviderSettlementInput` and
`EarnProviderSettlementCandidate` contracts. It runs through
`EarnVaultOperationRunner` without resolving an RPC endpoint. A warm observation
makes one `GET /api/orders/hash/{sourceSignature}`; a cold observation adds the
existing OAuth grant, and a revoked bearer can refresh once. No order creation,
missing-hash POST, eligibility, wallet or organization read runs here. Recovery
does not depend on current deposit entitlement.

Match the source hash in its economic role, wallet, fund code and mint,
Purchase/Sale direction, Solana network and USDC currency name. Connect may
encode the raw currency as `"2"`; its name supplies the currency identity.
Purchases match the conversion or deposit source and return the issuer share
hash. Sales match the incoming deposit source and return the conversion payout
hash, never a token-burn hash. A source hash cannot also prove delivery.

Only exact `Settled` supplies a candidate. Missing/inaccessible orders, unknown
statuses and missing hashes stay pending. `Failed`, `Order Failed`,
`Order Refunded` and `Cancelled` require recovery without claiming a refund or
payout. The write-scoped `fetch-hash` endpoint remains an operator action if
automatic hash population stalls.

Never settle an order from a Solana credit alone. A share mint or payout names
no source payment, so an equal purchase made outside SDP looks the same. The
[onboarding guide](../../docs/architecture/wisdomtree-onboarding.md#orders-connect-doesnt-show)
has the decision and its evidence. `settlement.ts` reports a 403 or 404 from the
order lookup as a `not_visible` observation; a failed login throws instead. On a
404 more than a day after source finality, the shared reconciler marks the order
unreported and checks it hourly. A 403 never does that.

The candidate names the owner's fund or USDC ATA and the Token-2022 or SPL
Token program. Its reported output (`token_amount` for Purchase, `net_value`
for Sale) is a conservative cross-check, not ledger evidence: missing values
or a mismatch with the finalized token delta cannot complete the operation.
This refuses an ambiguous aggregate credit rather than assigning it to one
order. The provider's precise amount conventions and batched-delivery behavior
still need live validation. The shared delivery-signature uniqueness guard
continues to prevent one receipt from settling multiple movements.

Mutable Connect identity, hash or output contradictions emit diagnostics and
remain retryable. Only the shared verifier's finalized chain contradictions
create durable holds; corrected issuer reports need no manual hold release.

## Deposit eligibility and fund transfers

Deposits require an active fund mint, a valid on-chain credential and an
unfrozen WTGXX account if one exists. `checkDepositEligibility` reads only
Solana. It needs no Connect call, API key or SDP customer link. The
[onboarding guide](../../docs/architecture/wisdomtree-onboarding.md#purchase-eligibility)
covers what the credential doesn't prove and what still needs Connect.

A subscription transfers USDC. The fund's transfer hook cannot stop that
payment if the customer cannot receive WTGXX. Keep the live
[eligibility check](../../docs/architecture/wisdomtree-onboarding.md#deposit-boundary-and-request-budget)
in the shared deposit path. `checkWisdomTreeConnectApproval` in `connect.ts`
serves the operator link only.

A redemption transfers fund tokens and runs the issuer's hook on chain.
`transfer-hook.ts` resolves the hook's live ExtraAccountMetaList. The WTGXX
list measured on 2026-08-28 uses a compliance-config PDA, two literal accounts
and two PDAs keyed by the source and destination owners. Refuse an extra
signer or an unresolved account with `WITHDRAW_REFUSED`. Failure to resolve
accounts alone does not establish a customer's KYC status.

Builds read every account they can name up front in one `getAccounts` request
(deposit: mint, owner fund ATA, on-receipt USDC ATA; redemption: mint,
on-receipt fund ATA, ExtraAccountMetaList, owner fund ATA). Hook resolution
reads through that snapshot and fetches any other seed account once.

`readVaultPositionsForOwners` derives each owner's Token-2022 fund ATA with no
request and reads them all through `readOwnerHoldings`: one
`getMultipleAccounts` per 100 accounts, no Connect call. It counts only the
ATA, as `readVaultPositions` does, and a missing ATA is zero. Measured on
mainnet on 2026-12-22 for 20 WTGXX holders: 20 `getAccountInfo` requests read
one owner at a time, 1 `getMultipleAccounts` read together.

## Mint verification

`verifyFundMintAccount` checks the mint's owner program, initialization,
pause state, decimals and transfer hook against `@sdp/types/wisdomtree-programs`.
Builders and the check before the first deposit broadcast share this guard.
Each registry entry comes from a decoded mainnet mint. The tests use the
WTGXX mint captured in `fixtures.test-helper.ts`.

## Verify against a live Connect tenant

Check these assumptions in
[`connect.ts`](../sdp-earn/src/providers/wisdomtree/connect.ts) with the
intended production permissions.

- Confirm `WISDOMTREE_SOLANA_BLOCKCHAIN_KEY` against
  `GET /api/orders/order-mapping`.
- Check organization GUIDs, wallet approval and token-specific freeze fields.
- Verify purchase and redemption hash roles, status, exact output amounts
  and finalized delivery. Offline fixtures cannot prove issuer settlement.

## Smoke test — the mainnet-fork proof

`src/smoke.surfpool.test.ts` is opt-in and never part of the ordinary offline
suite. It deliberately refuses anonymous/impersonated-holder testing. From the
repository root, provide a mainnet RPC, packed **production** Connect
credentials, and a user-controlled mainnet signer that really holds SOL, USDC,
WTGXX, and a live WisdomTree credential. Preload the three required variables
from a secure environment or secret manager; do not inline their values in an
interactive shell command where history can retain them. Then run the
Docker-only wrapper (the host never needs Node or pnpm):

```bash
scripts/kora-surfpool/e2e-wisdomtree.sh
```

The wrapper passes all three values into a pinned linux/amd64 container by
inherited environment-variable **names**, never values in process arguments;
all Node/pnpm work stays inside that image. The test checks the signer assets on
the remote mainnet first, resolves the real Purchase and Sale on-receipt wallets
through `getWisdomTreeOnReceiptWallet`, cryptographically signs every Surfpool
simulation with signature verification enabled, and asserts one-atom exact
source/destination deltas for both real on-receipt transfers.

Its negative hook control uses the same real signer and a fresh recipient. The
only `surfnet_*` state write clones the signer's real registrar credential
account shape into that recipient's exact derived KYC ATA; all cheatcodes are
then permanently locked before the positive hook and on-receipt proofs. There
is no SOL, USDC, or WTGXX funding shortcut, no noop/impersonated signer, no
fake settlement, and no broadcast. Consequently the proof exercises Connect
wallet resolution and the real on-chain legs, but does **not** claim that
WisdomTree struck NAV, delivered subscription shares, paid redemption proceeds,
or completed an actual transfer-agent order.

## Launch

Track [WTGXX launch requirements](../../docs/architecture/wisdomtree-onboarding.md#wtgxx-launch-status)
in the onboarding guide. Follow the
[Earn provider guide](../sdp-earn/src/providers/AGENTS.md) for offering changes.

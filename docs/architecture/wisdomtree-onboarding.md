# WisdomTree Earn customer onboarding

## WTGXX launch status

SDP does not offer WTGXX. It has no [shelf entry](../../packages/sdp-types/src/earn-shelf.ts)
or [enabled deposit cluster](../../packages/sdp-types/src/provider-access.ts).
Use the [provider guide](../../packages/sdp-earn/src/providers/AGENTS.md)
for catalogue and offering changes.

### Purchase eligibility

The fund must be active and the wallet must hold WisdomTree's soulbound
token (SBT) on Solana. WisdomTree mints it only after the wallet's owner
[passes KYC][audit]. If the wallet already has a WTGXX account, that account
must also be [unfrozen][freeze].

The check reads only Solana. It needs no Connect login, API key or SDP
customer link, so any wallet WisdomTree verified can pass. Asking Connect too
would need a Moderator login and would refuse verified wallets that belong to
another Connect organization.

Nothing else stops a bad deposit. The fund's
[transfer hook](../../packages/sdp-wisdomtree/src/transfer-hook.ts) demands the
same SBT, but it never runs on the USDC payment. WisdomTree delivers the
shares separately.

At finalized mainnet slot `484360863` (2026-12-21), every wallet with a WTGXX
balance held the SBT and no WTGXX account was frozen.

What the SBT doesn't tell SDP:

- **Which funds the wallet may buy.** All of WisdomTree's Solana funds share
  one SBT. WisdomTree told us directly that a freeze is the only other reason
  a holder can't buy, and that a freeze also lands on chain.
- **Whether WisdomTree can match the payment.** Connect ties an order to the
  organization that registered the wallet and [warns][on-receipt] that a
  transfer from a wallet it doesn't recognize may not be attributable.
  **Before launch**, confirm that every SBT holder can buy this way, so no
  USDC arrives without an order behind it.
- **A freeze with nothing to freeze.** A wallet that never held WTGXX has no
  account to freeze. **Before launch**, confirm with WisdomTree that it burns
  the SBT in that case.
- **A freeze in flight.** Connect [announces a freeze][webhooks] before Solana
  confirms it. A deposit in that window passes.

See the [deposit checks](#deposit-boundary-and-request-budget) for the exact
rules.

[audit]: https://dataspanapi.wisdomtree.com/pdr/documents/REGULATORY_MISC/WDT/US/EN-US/SOLANA-TOKENIZED-FUNDS-AUDIT-REPORT/
[by-hash]: https://docs.wisdomtreeconnect.com/connect/orders/by-hash
[freeze]: https://solana.com/developers/docs/tokens/basics/freeze-account
[on-receipt]: https://docs.wisdomtreeconnect.com/connect/orders/on-receipt
[webhooks]: https://docs.wisdomtreeconnect.com/guides/webhooks.md

### Connect access and settlement

The eligibility check and position reads work without Connect. A deposit
doesn't. With no production `WISDOMTREE_API_KEY`, the API answers 503
`PROVIDER_NOT_CONFIGURED` before it reaches the check, so no USDC moves. The
key covers:

- **Where to pay.** Each build asks Connect for the
  [on-receipt address][on-receipt], which WisdomTree says to resolve right
  before use and never hard-code. The address is the same for every
  organization and the call needs only read access, so an ordinary Connect
  login works. It doesn't have to be a Moderator.
- **Catalogue.** The [catalogue](../../packages/sdp-earn/src/providers/wisdomtree/client.ts)
  lists the fund only while Connect reports `can_trade` for SDP's own
  organization.
- **Settlement.** SDP follows each order through `/api/orders/hash/{hash}`.
  A 403 or 404 leaves settlement pending. Verify both a purchase and a
  redemption.

#### Orders Connect doesn't show

Connect [shows an order][by-hash] only to the organization that registered the
paying wallet and to a Moderator-Gateway with that organization as a client.
In production SDP is neither. WisdomTree told us the customer's business
contracts with it directly and would be the gateway, not SDP. So SDP's own login
gets a 404 for every customer order, and the operation stays `settling` even
after the shares arrive. The shares still count in the position and can be
redeemed, but its earnings stay blank until the order completes.

SDP leaves these orders open because Solana alone can't prove which order a
delivery belongs to. A WTGXX credit names the wallet and the amount, never the
payment. An equal purchase made outside SDP looks the same, so a stuck payment
could read as delivered. Of the 19 WTGXX purchases on mainnet through
2026-12-17, we could trace only 12 to a payment from the receiving wallet.
Redemption payouts carry no reference either.

If Connect answers 404 more than a day after the payment finalizes, SDP marks
the order unreported. One such answer is enough, even if Connect showed the
order before:

- The operation says it is waiting for the provider to report the order.
- SDP checks it hourly instead of every minute: 24 Connect requests a day
  instead of 1,440, and still no Solana reads.
- [Worker health](../ops/earn-worker-health.md) counts it in
  `provider_unreported`, not as an overdue delivery.

The mark settles nothing. Any other answer about the order clears it, and once
Connect shows the order, its status decides as usual. A 403 or a failed login
never sets the mark, because that is SDP's own access failing.

**Before launch:**

- Give SDP a way to see each customer's orders, with that customer's agreement.
  Until it has one, every order ends up unreported. Ask WisdomTree which of
  these it supports:
  - **A webhook.** The customer adds an SDP receiver to its own Connect
    organization, and WisdomTree [signs the order events][webhooks] it sends
    there. A settled event carries the payment and delivery hashes SDP matches
    on. SDP would have to build the receiver.
  - **Read access.** WisdomTree lets SDP's login read that customer's orders.
    The lookup SDP already has would then work as it is.
- Confirm that SDP can have an ordinary Connect login without being a gateway,
  and that the login reports `can_trade` for WTGXX. Deposits and redemptions
  need it to look up the payment address, and the catalogue drops a fund it
  can't trade.
- Check that the sdp-infra alert on `provider_unreported` is on. Someone has to
  ask WisdomTree about each order it counts.
- Verify the onboarding URL and wallet approval in each environment. The
  [Connect client](../../packages/sdp-earn/src/providers/wisdomtree/connect.ts)
  uses `grant_type=password` and requests `read write`, because the onboarding
  API writes.
- Confirm the redemption cutoff and trading calendar before changing the
  one-day estimate. SDP uses dated NAV for
  [fund AUM](../../packages/sdp-earn/src/providers/AGENTS.md#minimum-mainnet-deposit-tvl).
  Verify yield units in [Fund Details](https://docs.wisdomtreeconnect.com/dataspan/details/fund-details)
  and wallet-level payout attribution in [Connect accruals](https://docs.wisdomtreeconnect.com/connect/accruals/direct)
  before displaying either.

## Launch flow

The dashboard flow below requires WTGXX in the production project.

1. Open **Deposit** and select **Start onboarding with WisdomTree Connect**
   when prompted, or go directly to the portal. Complete business KYB and
   register the funding wallet's Solana address.
   [WisdomTree Connect](https://www.wisdomtreeconnect.com)
2. Wait for WisdomTree to approve the wallet and issue its SBT. Keep
   application documents in Connect.
3. Select that wallet in the WTGXX deposit form and click **Check again**. A
   wallet that passes can proceed to deposit review once the strategy is
   available in that project.

### Link the wallet as an SDP operator

Deposits don't need this link. It maps an SDP counterparty and its wallet to
the Connect customer that owns them, so the
[onboarding API](#existing-sdp-onboarding-api) can read that customer's status.
Like that API, it needs a Moderator login, so it can't run in production today.
Hosted runner setup and end-to-end validation are also pending. The bundled API
command requires an approved hosted runner with production SDP Postgres, the
audit ledger's Redis checkpoint, managed mainnet RPC and the production
`WISDOMTREE_API_KEY` for the assigned Connect Moderator. Apply the Earn
onboarding migrations (`0213` and `0214`) to the target database.

1. From the SDP records, take the production project ID (`$project`), its owning
   organization ID (`$org`) and the existing active business counterparty ID
   (`$counterparty`). From the project's active connected custody wallet, take
   `custody_wallets.id` (`$wallet_row`) and its Solana `public_key`
   (`$wallet_address`). Connect must have approved that same address.
2. In Connect, verify the business's active KYB and wallet approval. Take the
   configured Moderator's organization GUID (`$moderator`) and the distinct
   approved business's child organization GUID (`$child`) from the verified
   assignment. Record the match to the SDP counterparty and the wallet owner's
   authorization in a restricted evidence record.
3. Fill in the required operator identity, tracking ticket, reason and durable
   HTTPS evidence URL. The URL must be free of credentials, query parameters
   and fragments. The attestation records your portal verification.

```bash
node /app/link-wisdomtree-wallet.js \
  --environment production --organization-id "$org" --project-id "$project" \
  --counterparty-id "$counterparty" --custody-wallet-id "$wallet_row" \
  --owner "$wallet_address" --moderator-guid "$moderator" --child-guid "$child" \
  --operator "$operator" --ticket "$ticket" --reason "$reason" \
  --evidence "$evidence_url" --attestation verified_wisdomtree_portal_kyb_and_wallet
```

The command asks Connect whether the Moderator still has this customer, the
wallet is approved and WTGXX is tradable, then runs the deposit check on
Solana. It locks and rechecks the SDP records, then commits both links and one
audit entry together. The JSON result contains `counterpartyId`,
`custodyWalletId` and `replayed: false`. Repeating the same approved pair
returns `replayed: true`.

- If the scope check fails, confirm that the organization, project, business
  counterparty, wallet and custody connection are active and match.
- If trading eligibility fails, verify the child assignment, Connect wallet
  approval, WTGXX trading access, credential and freeze state.
- If eligibility can't be verified, check Connect's freeze data. The command
  needs one matching Solana wallet whose `is_frozen` agrees with
  `frozen_tokens`, but the
  [wallet list schema](https://docs.wisdomtreeconnect.com/openapi/connect.openapi.json)
  omits both fields from `WalletDetails`. Confirm the live response first.
- If an identity is already linked elsewhere or a claim is unresolved, follow
  [Durable state and recovery](#durable-state-and-recovery).
- If the audit write fails, restore access to Postgres and the audit checkpoint
  before retrying. The linked records commit only with the audit entry.

## Existing SDP onboarding API

SDP [won't be a Moderator](#orders-connect-doesnt-show), so this API has no
production login to run on. Customers onboard with WisdomTree directly, as in
the [launch flow](#launch-flow).

Earn uses WisdomTree Connect **Moderator credentials**, separately for sandbox
and production. An SDP customer is an existing project-scoped **counterparty**.
Business KYB records map that counterparty to the returned Connect child
organization GUID. Individual KYC records map to a person GUID. A retail
person's `organization_guid` identifies its moderator; it is never a child
mapping and does not enable the business-wallet deposit rail.

### Configure

- Set `WISDOMTREE_SANDBOX_API_KEY` / `WISDOMTREE_API_KEY` to the existing packed
  JSON `{ "clientId", "clientSecret", "username", "password" }` for one
  Moderator API user. Credentials and applicant assignments are environment-specific.
- For document references set `EARN_ONBOARDING_KMS_KEY_NAME` on managed GCP
  deployments. Local testing can use a separate 32-byte base64
  `EARN_ONBOARDING_ENCRYPTION_KEY`. Never reuse
  custody key material. The KMS transport uses the existing transport keys.
- Run migrations 0213 and 0214 before deploying the writer. They add tables,
  composite parent FKs and forced RLS; the previous API revision is compatible.
- Use a sandbox project and sandbox provider credentials for laptop testing.
  Connect onboarding sandbox works independently of Solana; it does not make
  WisdomTree's mainnet-only funds depositable on devnet.

### API flow

All paths below follow `/v1/earn/onboarding/wisdomtree`. Each request requires
an SDP API key or project-selected dashboard session. Reads take `earn.read`;
writes take `earn.execute` and a required `Idempotency-Key`. The project sets
the environment; callers cannot supply provider GUIDs or change parentage.
Responses use `Cache-Control: no-store`.

| Method and path                                 | Behavior                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /forms/{entityType}`                       | Current `business` or `individual` form, including `can_create`, template, choices, CDD conditions and agreements.                                                                                                                                                                                                                                                                                               |
| `POST /{counterpartyId}`                        | `{ application, documents? }`: create KYC, or save/submit the same business application.                                                                                                                                                                                                                                                                                                                         |
| `GET /{counterpartyId}`                         | Live provider status and business correction requests; `claimed` means operator reconciliation is required.                                                                                                                                                                                                                                                                                                      |
| `POST /{counterpartyId}/documents`              | `{ documentType, filename, contentType, contentBase64 }`; one PDF/JPEG/PNG, up to 20 MiB decoded; returns `{ documentId }`.                                                                                                                                                                                                                                                                                      |
| `POST /{counterpartyId}/corrections/{reasonId}` | Answer one reason with `values`, `explanation`, `attested`, or a customer-scoped `documentId`. Answering does not resubmit.                                                                                                                                                                                                                                                                                      |
| `POST /{counterpartyId}/wallets`                | `{ owner, signature? }`: register a Solana wallet only after business status is `active` and the moderator still has the child assignment. Proof of control of `owner` is required before anything is claimed: a base58 Ed25519 `signature` over the scope-bound registration message, or `owner`'s authorized binding as an active SDP custody wallet — config-owned or connection-owned — of the same project. |

Start from the current form's `submission_template`, use its choices exactly,
and collect each applicant's actual agreement answers. Never infer agreement
acceptance or choose a CDD tier to avoid collecting people. KYC is US-only,
requires a nine-digit SSN and has no draft. Business tax IDs and CDD sections
follow the form; SDP does not impose US SSN rules on foreign businesses.

For a business, set `application.entity_type` to `organization` and explicitly
set `application.status` to `draft` or `submit`. Upload files separately and
map their returned SDP IDs under `documents`, for example
`{ "formation_document": "earn_document_…", "authorized_rep-valid_id": "earn_document_…" }`.
SDP resolves each ID only within that exact organization/project/environment/
counterparty and supplies the full `{ blob_path, original_filename }` upload
object to WisdomTree. `documentType` can differ from the application slot:
`valid_id` uploads under `authorized_rep-valid_id`.

After corrections, POST the business application with `status: submit` to the
same SDP path before `correctionDueAt`. SDP injects the existing `org_guid`.
Do not send masked/blank GET readback as a new application: it is display data,
with numeric document references and redacted personal data. `submitted` and
unfamiliar statuses never imply approval. SDP reads status from Connect and
does not consume its webhooks. Only `active` businesses can register customer
wallets.

Wallet registration additionally requires proof of control. An external
wallet signs the deterministic scope-bound registration message (one line per
organization, project, environment, counterparty and owner address) with its
Ed25519 key and posts the base58 `signature`. An SDP-managed custody wallet
cannot sign arbitrary messages — its keys never leave SDP and no
arbitrary-message signing endpoint exists — so an active custody wallet bound
to the same organization and project is accepted instead: SDP generated and
holds that key, and only a project-authorized caller reaches this route. The
binding covers both config-owned wallets and connection-owned (BYOK) wallets
under an active custody connection. A binding of another project or
organization proves nothing. Because the address is globally unique per
environment and moderator additions are accepted immediately, an unproven
registration of someone else's address would block its real owner — so the
proof is verified before any claim row is written or any provider call is
made.

## Durable state and recovery

A unique database insert claims each customer before a provider create. A
concurrent loser cannot create a second applicant. Returned GUIDs are
first-write-wins and globally unique per environment. Even a failed 4xx can
have saved a business: the client preserves validated recovery GUIDs and the
service links one before returning the error. A later attempt continues that
same GUID. A confirmed rejection without a recovery GUID — WisdomTree
processed and refused the create (any other 4xx), or the request could never
start — wrote nothing, so the service releases the unverified claim: the
claim is archived (a soft delete that keeps its history) and a corrected
application can claim afresh and retry.

If a request times out, crashes, returns malformed data or otherwise fails
where the outcome is unknown, further creates for that customer return 409.
A named operator must use the audited operator-access path, verify the exact
customer against Connect's list/detail and the creating Moderator, then attach
the proven saved GUID with the repository's compare-and-set `link`. Never
match on name alone, delete a claim, guess a GUID, or create another business
just to inspect progress. If no unique applicant can be proven, involve
WisdomTree support. Wallet claims release the same way on a confirmed
rejection — the owner address is unique per environment across every
customer, so a refused registration must never block the real owner — while
an uncertain outcome (timeout, 5xx, malformed reply — the wallet may be
registered) keeps the claim like a customer create: reconcile before another
write. Archived claims are soft-deleted rows, never deleted history. Verify
the exact stored child's wallet registry before calling `linkWallet`.
Requests naming a new HTTP key cannot bypass these domain claims.

SSNs, CDD answers, document bytes and provider readback are never stored.
Only immutable identity references, claim state, and encrypted upload-reference
objects are persisted. Idempotent responses contain SDP IDs/state only. Error
bodies may echo personal data, so only validated recovery GUIDs and HTTP status
escape into errors. Uploaded references are encrypted with AAD binding the
organization, project, environment and counterparty; filenames stay encrypted.

## Deposit boundary and request budget

Custody and owner-signed deposits run the same
[check](../../packages/sdp-wisdomtree/src/deposit-eligibility.ts): two
sequential Solana RPC requests, with no Connect call and no database read. It
validates the issuer-owned `ComplianceConfigPDA` and its fund identity, then
reads both mints and the wallet's associated token accounts (ATAs) in one
batch. A pause on the WTGXX mint blocks payment even if the wallet has
never held shares. Each existing ATA must belong to Token-2022,
match the expected owner and mint, and be initialized and unfrozen. The
credential ATA must exist and hold exactly one token.
[Published audit, L-14](https://dataspanapi.wisdomtree.com/pdr/documents/REGULATORY_MISC/WDT/US/EN-US/SOLANA-TOKENIZED-FUNDS-AUDIT-REPORT/#page=30)

The credential mint comes from the issuer's config, never from SDP. The hook's
live account list derives its credential accounts from the same config bytes,
which a [test](../../packages/sdp-wisdomtree/src/deposit-eligibility.test.ts)
pins with the mainnet account.

Only deposit preparation defers the WTGXX mint and ATA checks to the
[builder](../../packages/sdp-wisdomtree/src/plan.ts). Its existing batch
reads the WTGXX mint for a pause, the sender's WTGXX ATA for eligibility
and rent, and the on-receipt USDC ATA. Each account is read once. The freeze
checks add no round trips. Eligibility takes two Solana requests. Preparing a
plan takes three including eligibility, plus Connect's on-receipt address
lookup and, when no login is cached, one OAuth grant.

`GET /v1/earn/deposit-eligibility?strategyId=…&walletId=…` is an internal
`earn.read` route. It resolves the wallet inside the caller's project and
wallet bindings, sends `Cache-Control: no-store` and meters reads at 30 per
actor and 120 per organization per minute. A fund pause returns 400 with
`details.reason` set to `provider_refused`. An ineligible wallet gets 200 with
`eligible: false`. Only a signed-in dashboard user with access to that custody
wallet sees `restriction: "fund_frozen"` when its WTGXX account is frozen on
Solana. The dashboard disables **Review** and offers **Check again** without
prompting the user to repeat onboarding. API keys get a generic verdict.

Deposit preparation and refresh return `409 CONFLICT` with
`details.reason` set to `deposit_ineligible` for an ineligible wallet. A caller
can supply any owner address, so the response never identifies a freeze.
An unavailable eligibility check returns 503. The operation worker checks
again before initial broadcast, including after delayed custody approval. A
known refusal stops the deposit with `DEPOSIT_REFUSED`. If the signature status
is unknown,
[recovery](../../apps/sdp-api/src/services/earn/vault-movement-reconciliation.service.ts)
can resend the same signed bytes while valid without a fresh check.
Withdrawals and settlement do not use deposit eligibility.

## Evidence and remaining live validation

Provider wire behavior is covered with offline fixtures, and migration,
concurrency, RLS, HTTP auth/idempotency and encrypted-reference tests run
against disposable local Postgres/Redis. No real applicant or production
provider call is used. A credentialed sandbox run must still measure the actual
Moderator tenant, current forms, create/upload/correction responses and child
assignment lifecycle. The provider documents drafts/corrections as contract
behavior, not a fully measured verification outcome.

The deposit check has run against mainnet. On 2026-12-21 the API's eligibility
path, with no Connect key, passed two wallets that hold the SBT (one with a
WTGXX account, one without). It refused a wallet with an empty WTGXX account
and no SBT, and an address WisdomTree never verified. Each check made two
Solana requests, plus the RPC pool's shared cluster probe. In simulated WTGXX
transfers to four wallets of the same kinds, WisdomTree's own hook gave the
check's answer every time. No deposit was sent, so share delivery and
settlement are still unproven.

Use the [Postman walkthrough](https://docs.wisdomtreeconnect.com/connect/onboarding/postman)
and [business walkthrough](https://docs.wisdomtreeconnect.com/guides/onboarding-business.md)
to verify the internal onboarding API. Production calls use
`api.wisdomtreeconnect.com`. Sandbox calls use `api.sandbox.wisdomtreeconnect.com`.

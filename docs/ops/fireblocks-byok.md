# Fireblocks BYOK

Fireblocks **BYOK is in beta**. Its shared maturity entry publishes BYOK setup, signing,
OpenAPI, the playground and the customer guide on beta and experimental channels; a stable
deployment does not offer it yet.
Managed Fireblocks custody remains beta, and Earn retains its own beta gate.
Organization entitlement (`providerOverrides`) is still required: beta publication does not
make Fireblocks the default provider or enable it for every organization. Release
channel and Solana network are independent; a beta deployment can use devnet or mainnet.

Fireblocks connections use the same project-scoped encrypted credential lifecycle as Privy:
installation, credential checks, replacement, rotation, rollback, deactivation, and secret
retirement. Organization entitlement to Fireblocks is still required. Deploy the Fireblocks migrations `0160`–`0163` before the API. They extend
the GCP reservation and cleanup constraints, enforce one unfinished Fireblocks installation,
and add tenant-isolated, encrypted CSR registration storage.

If a local development database already applied Fireblocks migrations from an earlier
PR revision, record their new filenames before running migrations. Their SQL is unchanged;
`main` now uses the earlier numbers for other features. This prevents replaying the CSR
table creation or constraint changes after their validation migration already ran:

```sql
UPDATE schema_migrations
SET version = '0161_fireblocks_byok.sql'
WHERE version = '0152_fireblocks_byok.sql'
  AND NOT EXISTS (
    SELECT 1 FROM schema_migrations WHERE version = '0161_fireblocks_byok.sql'
  );

WITH renames(old_version, new_version) AS (VALUES
  ('0153_fireblocks_csr_requests.sql', '0160_fireblocks_csr_requests.sql'),
  ('0154_fireblocks_byok.sql', '0161_fireblocks_byok.sql'),
  ('0156_fireblocks_unfinished_index.sql', '0162_fireblocks_unfinished_index.sql'),
  ('0157_fireblocks_credential_checks.sql', '0163_fireblocks_credential_checks.sql')
)
UPDATE schema_migrations AS applied
SET version = renames.new_version
FROM renames
WHERE applied.version = renames.old_version
  AND NOT EXISTS (
    SELECT 1 FROM schema_migrations WHERE version = renames.new_version
  );
```

If a development database already applied an earlier PR version of the CSR migration without
the status column, apply this compatibility update before starting the new API.
Preserve the database and payment receipts used for mainnet testing.

```sql
ALTER TABLE fireblocks_csr_requests
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'
  CHECK (status IN ('active', 'archived'));
UPDATE fireblocks_csr_requests SET status = 'archived'
  WHERE encrypted_private_key IS NULL;
```

## Connect a workspace

In the dashboard, choose **Generate and download CSR**. Safe Proxy generates and keeps a
dedicated RSA-4096 key for this organization, project, and registration attempt; the key never
reaches the API or its database, and only the public PKCS#10 CSR is returned. No signing key or CSR is shared across customer organizations.
The dashboard presents this registration walkthrough inline:

1. In Fireblocks Console, open **Developer Center → API Users → Add API user**.
2. Name the API user **SDP** and choose **Editor**. Keep the customer's designated signer in
   the transaction policy. A new API Co-signer is not required for this integration.
3. Upload the downloaded CSR, select **Add user**, and complete the workspace's required
   approvals. Wait for the API user to become active.
4. Copy **API User (ID)** (also called the API key) into SDP and choose **Load vaults**.
5. Select the vaults to connect by name, then choose **Connect and verify**. SDP imports each
   selected Solana wallet and defaults its label to the Fireblocks vault name. Users can rename
   these wallets afterward. No manual vault-ID entry is needed.

Never import a customer's private key. This follows Fireblocks' [third-party integration
guidance](https://developers.fireblocks.com/docs/integrate-fireblocks-with-third-party-service-providers).

Discovery uses the project's generated signing key and API user ID to call the real
`GET /v1/vault/accounts_paged` endpoint, filtered to the project's Solana asset, with explicit
50-vault pagination. It returns only IDs, names, and Solana availability. It does not consume
the CSR or persist the API user ID. Only configured server endpoints are contacted; provider
pagination URLs are never followed. Up to 20 vaults can be selected per connection. Completion
re-reads their names, verifies every address through SDP's custody client, and imports the entire
selection atomically under one credential. An active wallet on another Fireblocks connection in
the project blocks the entire selection unless that connection is deactivated.

Migration 0264 deactivated some legacy connections and retained their wallet records. To reconnect
a vault from one of those connections, start a new setup. SDP verifies the address again and creates
a new wallet record. The original wallet ID, connection and history stay together. Update any API
key scoped to the old wallet to include the new one, then use the new wallet's SDP ID as
`sourceCustodyWalletId` for transfers. A failed installation has already consumed its CSR, so
start with a new CSR and API user.

The API accepts only a generated signing-key reference, API user ID, and selected vault IDs. Generation
is authenticated, entitlement-gated, rate-limited, audited, and idempotent. Registrations are
bound to their organization and project, expire after seven days, and can be resumed after a
reload. The private key lives only in Safe Proxy's credential store, under the credential id
the registration's credential takes. On submission the API user ID joins it there as the
credential's stored version, and the registration is archived once the credential holds it. The
secret-retirement worker destroys the keys of expired, unused registrations in bounded batches. Responses expose only public CSR data and,
for stored credentials, the API user ID suffix. Rotations generate a new key and CSR.

After registration, the credential cleanup job uses the CSR's exact key version to retire
the standalone key. It preserves the joined version. For both Fireblocks and Privy, the
five-minute job checks Postgres for work. Healthy imports generate no recurring version
listings. A cancelled write without an acknowledged version keeps its secret scheduled
for inventory because a late write can appear after an empty result. A late acknowledgement
moves that work to exact-version cleanup. Containers from before migration `0279` get one
initial inventory, retried until it succeeds.

The project environment decides the Fireblocks native asset: `SOL_TEST` for sandbox and `SOL`
for production. The credential does not store it; every read, signature and policy check takes it
from the project's network. A credential stored before this change still carries the asset and is
used only while it matches the project's network. The Fireblocks API endpoint also follows the
project environment and is fixed in code: sandbox projects use the Developer Sandbox host
(`https://sandbox-api.fireblocks.io`) and production projects use `https://api.fireblocks.io`.
Neither deployment settings nor credential submissions can override the endpoint or the asset.
The API user must belong to a workspace
that endpoint serves: a Developer Sandbox workspace for sandbox projects, a Mainnet workspace
for production projects.

Verification reads each vault address through SDP's custody client and attaches those
existing wallets. It does not create a vault,
propose a transaction, or transfer funds. Later wallet creation uses the same connection's
credentials to create another vault and Solana asset wallet.

Rotation and rollback verify the pinned primary vault, network, and every attached wallet's
Solana address, including inactive wallets. Each distinct vault is read once through
SDP's custody client using the replacement credential. Missing permissions or changed addresses
leave the current credential in place; temporary provider failures remain retryable. Before
committing, SDP locks and rechecks the wallet set so a concurrent import or address change
cannot bypass verification. API user keys may change, but a credential cannot silently
redirect the connection to another vault or workspace. Each signing request also checks the
requested wallet's ownership and signer address. Deactivation in SDP does not revoke the
API user in Fireblocks.

## Transaction approval

Direct SOL and USDC payments through `POST /v1/payments/transfers/execute` use Fireblocks'
[TRANSFER operation](https://developers.fireblocks.com/api-reference/transactions/create-a-new-transaction).
SDP resolves the exact project wallet and its encrypted BYOK credential. Fireblocks builds the
transaction, applies the workspace's approvals, signs and broadcasts. The source vault needs
SOL for fees (also when sending USDC); SDP's local/Kora fee sponsor is not involved.
No RAW-signing permission or SDP Signer check is required for these payments.

USDC is resolved by its exact Solana mint (`issuerAddress`) and `nativeAsset` in Fireblocks'
asset catalogue, never by symbol alone. The Pay token picker offers only native SOL and the
current network's canonical USDC mint for Fireblocks BYOK. Other tokens and ramp-deposit
reuse are rejected by this direct-payment path. Managed Fireblocks native payments refuse synchronous signing. Custom program calls use provider-owned async PROGRAM_CALL through the custody client.
Sync-only endpoints reject Fireblocks instead of waiting for signed bytes.

SDP sends the exact selected address using `ONE_TIME_ADDRESS`. Fireblocks resolves matching
whitelisted destinations in its workspace; unmatched destinations require one-time transfers
to be allowed by the workspace. The read-only SDP checks do not change the submitted address.
An SDP contact alone does not whitelist an address. Manage whitelisting in Fireblocks. The SDP memo becomes a Fireblocks note, not a Solana memo instruction.

Before submission, SDP durably stores the intent and atomically claims a single create attempt.
The SDP transfer ID is Fireblocks' permanent `externalTxId`; transaction creation does not
send Fireblocks' time-limited `Idempotency-Key` header. SDP separately deduplicates the caller's
request using its own idempotency key.

New direct transfers also record `initiated_by_principal` from the authenticated
money context before proposing. It uses the canonical `MoneyPrincipal` identity
(for example, `{kind: "member", userId: "..."}`), without role or grant snapshots.
The field is internal and stays unchanged on retries, status reads and settlement;
`initiated_by_key_id` remains separate audit evidence. Migration `0226` leaves
historical rows null and accepts writes from the previous API revision. Never
reconstruct their authority from the ambiguous audit ID. D4 restores this
principal for live re-admission and best-effort cancellation; see
[submission recovery](#submission-recovery-and-access-revocation).

The payment's critical audit intent stays open while the proposal awaits approval. The read or
cron run that settles the payment (confirmed, failed, rejected or expired) closes it with
Fireblocks' outcome in the same transaction as the status change, as the pending-transfer job
does for a signed payment; acceptance alone is never audited as success.

The payment goes through the same custody waist as every signed payment (ADR 0007). The
waist resolves a Fireblocks BYOK wallet to a proposer rather than a signer
(`services/custody/signing/admitted-transfer-proposer.ts`), with the same checks at resolution: runtime
availability, wallet purpose and provider entitlement. Immediately before the provider POST, the
proposer re-reads the wallet row and Connection, checks connection, account, vault, source address
and network against the stored intent, and makes the same live money-admission decision a signature
makes. A local refusal marks the intent failed without a POST. Credentials never leave the waist,
and previously decrypted credentials are never carried from preparation into submission. Only the
proposer may call `createFireblocksTransfersFromCredential` (`pnpm check:value-movement`). This adds no Fireblocks
or Solana RPC requests.
The request returns `processing` while approval is pending. Dashboard transfer
reads reconcile with GET by external ID. The recovery worker can also POST a
cancellation after recording a live-admission refusal. Unknown outcomes, including
a timeout, missing proposal, or unavailable credentials, stay processing. Do not
create a replacement until the original has been reconciled. A crash before the
create call may require manual reconciliation; automatic resubmission is
deliberately not implemented.

Connection deactivation or a failed connection check blocks new payments but does not stop
these status reads. Recovery verifies the stored connection, provider account, vault and source
address before reading the retained active credential. It does not require an active wallet or
a healthy connection, and it stops polling once the payment settles. Credential revocation or
loss of provider access still requires operator intervention. A disabled connection
refuses worker re-admission and triggers best-effort cancellation; it cannot
guarantee that an accepted transfer stops.

Fireblocks transaction ID, status and substatus are visible in SDP. COMPLETED with a valid
Solana signature records confirmation only after the external ID, vault, asset, destination,
and exact decimal payment/net amounts match the stored intent. Missing or mismatched details
stay processing for reconciliation. The existing chain-finality job checks finalization.
Terminal provider failures record their reason. A policy block (`BLOCKED` with
`BLOCKED_BY_POLICY`) records the custody policy refusal instead: the message a refused signature
gets and `CUSTODY_POLICY_REFUSED`, which a replay of the key answers with 422 (HOO-2478). Sign-only
signing answers the same block with 422 `CUSTODY_POLICY_REFUSED`; a `BLOCKED` without that
sub-status answers 400 `SIGNING_BLOCKED`. The transaction details page
refreshes every 15 seconds while pending. The bounded local signing timeout described below does not apply
to these intents.
Existing failed RAW attempts remain failed and are never retried by this implementation.

## Async arbitrary program calls

Every new Managed and BYOK program-call create uses the provider-neutral async custody capability
on `CustodyRuntimeTargets`. Earn operations drive it for this launch; legacy sync-only module endpoints explicitly refuse Fireblocks until their domain workflows migrate. Fireblocks receives the unsigned legacy or v0 transaction
with `signOnly: false` and `useDurableNonce: true`. It owns approvals, nonce management,
fee payment and broadcast. Fund the vault's SOL balance for fees and rent. No Kora
address lookup, sponsorship signature or SDP submission runs for this path.

For policy checks, compare the [custody review](../../apps/sdp-docs/content/docs/earn/integration-details.mdx#review-a-custody-transaction)
for the submitted `actionId` and `version` against the Program Call rule's
initiator, vault, programs and destinations. The API key must include the
wallet in scope. Verify nonce and compute changes separately in Fireblocks.
An API key polling the operation gets the pending approval deadline in
`nextAction.expiresAt` when known.

`custody_async_transactions` holds one immutable execution per operation attempt.
The row and any pending Earn deposit-exposure reservation commit before the create
is claimed. The row id is the provider's permanent `externalTxId`.

- `prepared → claimed` gives one worker a one-minute preflight lease. It resolves
  credentials and checks the vault without holding the operation lock. Recovery
  closes an abandoned preflight with `CUSTODY_NOT_SENT`.
- `claimed → dispatching` commits after live admission and the deadline check.
  A short transaction checks the operation lease, cancellation and ledger version.
  It releases the lock before the provider POST. Cancellation confirmed before
  dispatch ends the operation as `cancelled`.
- On a timeout or unknown response the operation worker looks up the original
  external id and never repeats the create. Retain the reservation until the
  outcome is known.

Earn allows 24 hours from accepted submit, or five minutes for a swap-funded
deposit. Admission checks deposit eligibility before create. While approval is
pending, the worker rechecks permission alone. At the deadline it requests
cancellation on the next cancellable observation and tracks the final outcome.
Cancellation immediately removes the approval prompt and wakes recovery. The ledger
claims each cancel POST; acknowledgements are polled without another POST, while
declined or ambiguous attempts retry at least five minutes apart. A transient admission
outage keeps observing; a stale recovery error cannot turn it into a cancellation.

The wallet overview warns below 0.01 native SOL using the existing balance read
(zero extra RPCs). This is an advisory fee and rent buffer. Position detail and list
responses also report wallet-paid fees for async custodians, even for an otherwise
sponsored strategy. Async review returns `terms.fees: null`. The provider sets
the final message and compute price, so each preparation skips one
`getFeeForMessage` call (one to zero). Earn reserves provider-added packet space before its existing
compact-route retry (204 bytes for Fireblocks nonce accounts, signature and encoding
overhead); a base transaction fitting 1,232 bytes alone is insufficient.

Fireblocks manages durable nonces. SDP requests best-effort cancellation
through Fireblocks and waits for the provider's terminal outcome.
[Cancel a transaction](https://developers.fireblocks.com/api-reference/transactions/cancel-a-transaction).

Fireblocks offers an optional API Co-signer Callback Handler for a workspace that
designates a paired API signer. It can approve or reject before signing. SDP neither
integrates nor requires the handler.
[Fireblocks API Co-signer architecture](https://fireblocks.readme.io/docs/cosigner-architecture-overview).

The provider adapter maps status and verifies its permitted transaction transformations.
Fireblocks' `SIGNED`, broadcasting and unfamiliar states remain in progress. On
`COMPLETED`, SDP reads a successful finalized chain receipt, permits only the nonce
and compute-budget changes, and verifies every value-bearing instruction and fee
payer against the stored request. Chain bytes, finalized slot, block time and inclusion
height are retained for accounting only. Queued redemptions reuse verified creation
evidence and still read current closure history. No second creation-history read is
required after RPC history pruning. Refused redemption-release receipts retain their
occupied-address fence pending investigation.
Execution height is recorded separately from the prepared build's validation cutoff;
recovery never rebroadcasts a signature owned by the async ledger. Provider completion alone does
not establish an Earn payout.

Both the signer waist and sponsor boundary reject async-only wallets with
`BAD_REQUEST`, reason `async_custody_required`. The sync signer check is unavailable
for Fireblocks, and the dashboard hides it. Existing sync-only product flows are
not converted into implicit live broadcasts. Payloads needing
another signer are refused before a provider create, because nonce insertion would
invalidate that signature.

Historical sign-only rows remain readable and cancellable. The old reconciliation
cron drains those rows; the operation worker observes or cancels a legacy attempt
without creating a replacement. Already returned signed bytes are observation-only.
Native BYOK `TRANSFER` retains its existing asynchronous flow.

Keep the BYOK connection available throughout reconciliation. If a dispatch
still lacks a provider outcome five minutes after the cutoff, look for
`investigation_required` on `sdp_api_custody_async_overdue`. Check the bound
workspace using the original external id. Keep the reservation and credential
in place while the worker reconciles. Do not submit a replacement. See
[the admission decision](../decisions/0007-money-admission.md) and
[async custody architecture](../architecture/custody-async-execution.md).

## Resolve a held Earn execution

Use the API image for the affected environment with system database access,
the audit checkpoint store, the configured RPC and Safe Proxy. This is an
operator command. There is no HTTP endpoint. Never retry the create, alter a
nonce, or clear the reservation by hand.

1. Identify the original operation, its current attempt and the custody row
   from the alert. Match the organization, project, environment, wallet,
   vault and build. In `custody_async_transactions`, `id` is the Fireblocks
   `externalTxId` (`catx_…`). The ledger's `external_id` is SDP's attempt ID
   (`opat_…`). The Fireblocks transaction ID is a third identifier.
2. Record the evidence and the operator's decision in the incident. Use an
   access-controlled HTTPS link without credentials or signed query strings.
   Keep the original holds if any effect is uncertain.
3. Choose one attestation below. Use the original signature and
   exact network fee in lamports from the finalized receipt for either
   receipt decision. Account for any fee even if the intended action had no
   effect on the position.

### Missing dispatch

Use `confirmed_never_sent` only for a `dispatching` request at least five minutes
past the approval deadline. Confirm that the sender has stopped. Independently
verify in the bound workspace, by external ID, that Fireblocks never accepted
the request. A timeout, expired quote or missing lookup alone is insufficient.
The command repeats the lookup through the original binding. Any provider
record or read error stops it.

If the original API user was revoked or the credential is inactive, leave the
reservation and Connection in place. Record the failed read and binding IDs
in the incident. Escalate to custody on-call and the tenant's workspace
administrator. Ask them to verify the external ID with Fireblocks support
and restore read access through the original binding if authorized. Never
substitute another credential, bypass a revocation or clear a hold manually.
If access cannot be restored, keep the incident open for an audited recovery
with the custody and Earn owners. The command cannot retire the dispatch.

**This attestation is final.** The custody row becomes `failed`. The operation
fails with `CUSTODY_NOT_SENT`, or ends cancelled for an existing owner cancellation.
The worker stops polling. If the request appears **before** that commit, let
the worker reconcile it. If it appears **afterwards**, stop new activity on
the affected wallet and prevent any replacement or reuse of the request
address. Escalate immediately to custody and Earn on-call and the workspace
administrator. Preserve provider history, IDs, the audit entry and finalized
chain evidence. Have the administrator reject a still-pending approval.
Reconcile any landed effects, exposure, position and request ownership through
an audited incident repair before resuming. The worker cannot reopen the row.

### Refused receipt

- `confirmed_no_earn_effect` requires independent evidence that no deposit,
  withdrawal, escrow change or redemption release occurred. Check finalized
  instructions, inner instructions, balances, shares, request account and
  events. The command refuses if any approved instruction appears, including
  among extra instructions or with changed privileges. Acceptance preserves
  the signature and provider completion, records `operator_confirmed_no_effect`
  and closes the operation as failed.
- `confirmed_landed_effect` requires the intended effect, exact fee and matching
  instructions, account roles and authority. The command verifies the finalized
  receipt and wakes the same observation-only attempt. The Earn worker still
  has to record the movement, request or release and confirm settlement.

For a landed effect, `feeLamports` acknowledges the actual fee even above the
automatic ceiling. If the fee payer changed, add `acknowledgedFeePayer` with
the **executed** payer address. If the transaction used a recent blockhash in
place of a durable nonce, add `"acknowledgedLifetime": "blockhash"`. Include
both fields when both differ. Omit each field when that check matched.
Missing, incorrect or unnecessary acknowledgements stop the command. The audit
record includes every acknowledgement. An unreadable receipt stays held.

For a changed transaction with possible financial effects, escalate the incident
and preserve the holds. Never use a no-effect attestation to make a disputed
position available. Fireblocks retains control of nonce management throughout.

### Run the resolution command

Prepare a private JSON file using the real values from the incident. This example
shows a fee-only dispute. Omit `signature` and `feeLamports` for a missing dispatch.

```json
{
  "environment": "sandbox",
  "organizationId": "org_example",
  "projectId": "prj_example",
  "operationId": "op_example",
  "attemptId": "opat_example",
  "executionId": "catx_example",
  "operator": "on-call-handle",
  "ticket": "INC-42",
  "reason": "Verified the intended movement and the actual fee on the finalized receipt",
  "evidence": "https://example.com/incidents/42",
  "attestation": "confirmed_landed_effect",
  "signature": "REPLACE_WITH_FINALIZED_SIGNATURE",
  "feeLamports": "1000001"
}
```

Run from the checkout with the configured environment. The bundled equivalent
is `node dist/resolve-earn-custody.js < resolution.json` in the API image.

```sh
pnpm -C apps/sdp-api earn:custody:resolve < resolution.json
```

The command checks the attempt, lease and execution version after the external
reads. If another worker wins, re-read the operation and review fresh evidence.
The audit entry, ledger decision, operation update and applicable release of
holds commit together. A closed dispute cannot be resolved twice. Check the
`maintenance` audit record for the `earn_operation` and follow the original
operation. Verify exposure and cost basis, queued request or escrow tracking,
and PDA ownership where applicable. A verified transaction can still have
outstanding settlement.

## Legacy obligation check before rollout

The launch owner reports no mainnet funds through Fireblocks yet. Confirm the
absence of recurring delegations, funded DvP escrows and pending legacy approvals
immediately before enabling this revision. Record the operator, environment,
time and evidence in the release record. These queries identify candidates.
Run them using an authorized read-only session with visibility across the
production tenants being enabled.

```sql
SELECT DISTINCT recurring.id, recurring.project_id, recurring.status,
       recurring.subscription_pda, wallet.id AS custody_wallet_id
FROM payment_recurring_payments recurring
JOIN custody_wallets wallet
  ON wallet.public_key = recurring.source_address
 AND wallet.organization_id = recurring.organization_id
 AND wallet.project_id = recurring.project_id
WHERE wallet.provider = 'fireblocks' AND wallet.environment = 'production';

SELECT DISTINCT trade.id, trade.project_id, trade.status,
       trade.swap_dvp, trade.escrow_a, trade.escrow_b
FROM dvp_trades trade
JOIN projects project ON project.id = trade.project_id
JOIN custody_wallets wallet ON wallet.public_key IN
  (trade.user_a, trade.user_b, trade.settlement_authority)
WHERE wallet.provider = 'fireblocks' AND wallet.environment = 'production'
  AND project.environment = 'production';

SELECT proposal.id, proposal.project_id, proposal.kind, proposal.provider_phase
FROM custody_proposals proposal
JOIN projects project ON project.id = proposal.project_id
WHERE proposal.provider = 'fireblocks' AND project.environment = 'production';

SELECT operation.id AS operation_id, attempt.id AS attempt_id, attempt.project_id,
       operation.status, attempt.proposal_binding ->> 'externalId' AS external_id,
       attempt.dispatch_started_at
FROM operation_attempts attempt
JOIN operations operation
  ON operation.id = attempt.operation_id
 AND operation.organization_id = attempt.organization_id
 AND operation.project_id = attempt.project_id
 AND operation.environment = attempt.environment
WHERE attempt.environment = 'production'
  AND attempt.proposal_binding ->> 'provider' = 'fireblocks'
  AND attempt.dispatch_started_at IS NOT NULL
  AND operation.status NOT IN ('completed', 'cancelled', 'failed');
```

Legacy Earn approvals can exist only in `operation_attempts.proposal_binding`.
Check every dispatched attempt against its Fireblocks workspace by external ID,
even when `custody_proposals` is empty. Hold rollout while any outcome is unclear.
Never resubmit a request to investigate it.

Inspect each candidate's on-chain delegation or escrow and original Fireblocks
approval. Resolve any outstanding obligation before enabling the sync ban.
An operator must hold rollout if an obligation still needs a legacy SDP exit.
The sync ban includes Managed devnet wallets. Confirm the Managed sandbox owner
and policy as part of live devnet testing.

## Request budget

All operations below make **zero Solana RPC calls** in the custody adapter:

| Operation                         | Before                                                                                         | After                                                                                                                                                        |
| --------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CSR generation / download         | Unsupported                                                                                    | Zero Fireblocks requests                                                                                                                                     |
| Named vault discovery             | Manual vault-ID entry                                                                          | One Fireblocks GET per page of up to 50 vaults                                                                                                               |
| Initial BYOK verification         | One address GET for a manually entered vault                                                   | Two Fireblocks GETs per selected vault: current metadata and address; no duplicate primary-address read. Legacy single-ID submissions retain one address GET |
| Credential check                  | Unsupported                                                                                    | One Fireblocks address GET                                                                                                                                   |
| Rotation or rollback verification | One primary-vault address GET                                                                  | One Fireblocks address GET per distinct vault across the primary and attached wallets; reuse the primary result                                              |
| New vault provisioning            | Three Fireblocks requests for managed wallets                                                  | Same three requests for managed and BYOK: vault POST, asset POST, address GET; reuse the returned address                                                    |
| Native SOL payment                | Address GET, RAW POST, approval polls, local blockhash/sponsorship/submission/confirmation RPC | One TRANSFER POST, zero Solana RPC at send; one GET per status poll, throttled to once per 15 seconds per transfer                                           |
| Native USDC payment               | Same RAW path plus live mint/token-account reads                                               | Same as SOL plus one static catalogue GET on a five-minute cache miss; concurrent reads shared, failures not cached                                          |
| Arbitrary program call            | Address GET, sign-only POST, approval polls, SDP sponsorship and broadcast                     | One address GET and one durable program-call POST; recovery reads the external id, never repeats the POST                                                    |
| Async execution cancellation      | Signing timeout cleanup                                                                        | One external-id GET per observation; at most one cancel POST when that observation is cancellable                                                            |
| Finalized async receipt           | Signature returned for local submission                                                        | One `getTransaction` and one `getBlock`; v0 lookup tables add one batched account read when present; later accounting reuses the verified receipt            |

Credential-version changes select a fresh adapter. No provider-account address is inferred from
deployment credentials or another connection's signer cache.

The receipt reads above add two Solana RPC requests (three with lookup tables) after provider completion and replace local sponsorship, broadcast and post-sign lifetime checks. Instruction preparation and domain settlement reads are unchanged. A recovery batch containing only provider-owned signatures with missing history uses one status batch read and skips height and expiry-proof reads; mixed batches retain those shared reads only for SDP-submitted transactions.

Payment RPC budget for synchronous custodians: single-payment builds still use one `getLatestBlockhash` call, moved after
instruction preparation. Fast signing adds zero reads. Signing lasting at least 15 seconds
adds one `isBlockhashValid` call per signed transaction (including each slow batch chunk),
whose result gates sponsorship and broadcast. The helper resolves the memoized RPC client
from the open cluster scope; it does not accept a caller-supplied client. This adds no RPC
requests beyond the lifetime check above. There is no automatic rebuild or signing retry.

## Opt-in live tests on local mainnet

`scripts/fireblocks-live.mjs` exercises a running local SDP API using an SDP API key. The
`signer` is a legacy unsupported diagnostic; `payment` uses native TRANSFER through SDP;
the runner never receives or exports a Fireblocks private key. These commands do not run in CI.

Before testing:

1. Use a production SDP project, a mainnet RPC, and a Fireblocks Mainnet workspace (production
   projects always call `https://api.fireblocks.io`). Complete CSR registration and connect the existing SOL vault in the
   dashboard. Enable the connection for runtime execution. Allow TRANSFER initiation and the intended one-time destination in the workspace policy.
   Keep SOL in the source vault for network fees. Enable Program Call permission when testing async operation execution.
2. Fund the source vault with the payment asset and enough SOL for fees and any token-account
   rent. Async program calls use the vault as fee and rent payer.
3. Create a production SDP API key bound to the selected wallet. Grant `projects:read`,
   `wallets:read`, and `wallets:write`; payment testing additionally requires `payments:write`
   `payments:read`, and authorization for `payment_transfer_execute`. Keep the API key locally.
4. Copy `docs/ops/fireblocks-live.example.json` to an ignored private path, such as
   `.secrets/fireblocks-mainnet/live-test.json` (directory mode 700, file mode 600). Fill in the
   project ID, SDP custody wallet ID, matching mainnet RPC, and SDP fee payer. For a payment,
   explicitly choose a recipient, mint (`SOL` for native SOL), and decimal amount. The custody
   wallet ID is the SDP row ID, not the numeric Fireblocks vault ID.

From the repository root, enter the SDP key without putting it in shell history (macOS zsh):

```sh
read -rs 'SDP_LIVE_API_KEY?SDP API key: '
export SDP_LIVE_API_KEY
node scripts/fireblocks-live.mjs preflight --config .secrets/fireblocks-mainnet/live-test.json
```

`preflight` reads the project and wallet from SDP, verifies the mainnet genesis hash,
and reads the source vault account. It does not contact Fireblocks. The historical
`signer` command now receives `async_custody_required`; use the operation API and
its original provider transaction id for async program-call testing.

Only after reviewing the configured destination and amount, explicitly send one real payment:

```sh
node scripts/fireblocks-live.mjs payment \
  --config .secrets/fireblocks-mainnet/live-test.json \
  --send-mainnet --receipt .secrets/fireblocks-mainnet/payment-01.json
unset SDP_LIVE_API_KEY
```

This mode persists the exact payment intent and an idempotency key before submitting it,
then checks SDP's response and the mainnet signature status. It uses the same transfer route
as the dashboard. Approve the proposal in Fireblocks; Fireblocks signs and broadcasts afterward. A pending
result is expected while you approve. Run `node scripts/fireblocks-live.mjs status --config
<config-file> --receipt <same-receipt-file>` to reconcile without submitting again.
Preserve the receipt if the request times out or has an unknown outcome. Reusing the same
command and receipt reuses the same idempotency key; a changed payment is refused. Do not
delete or replace the local database between retries. Use a new receipt path only for an
intentional new payment. Any SDP policy approval must also be completed in the dashboard.

`node --test scripts/fireblocks-live.test.mjs` tests the runner's guards with a fake transport;
it is not evidence of a successful live Fireblocks integration. Report live checks separately.

## Verification

CSR tests independently verify RSA-4096 PKCS#10 signatures with OpenSSL and check that the
JWT SDP signs for Fireblocks requests verifies against the generated CSR public key. Route tests exercise tenant
and project isolation, idempotent generation, expiry, key retirement, encrypted storage, replay,
network pinning, provider isolation, signed paginated vault discovery, multi-vault imports,
provider and database failure rollback, duplicate-vault rejection,
credential rejection, rotation and rollback, wallet ownership, additional vault provisioning,
and GCP cleanup reservations against PostgreSQL. The signing test uses SDP's custody client
with mocked Fireblocks HTTP responses and a locally generated Ed25519 signature.
Dashboard tests cover submission, rotation, and the existing Privy lifecycle. These tests do not
replace an approval-policy check against a real Fireblocks workspace.

Provider build suites send deposit and withdrawal plans through the real Fireblocks
adapter with mocked HTTP: Kamino and Veda use recorded chain data; Jupiter Lend uses
its real SDK against an in-process chain; WisdomTree uses its real subscription and
Token-2022 redemption builders; Ondo and Hastra stub their admitted Jupiter swap leg.
Plume also covers immutable CCTP transactions with existing protocol signatures.
The shared harness substitutes a local signing key for recorded owners and verifies
the exact serialized proposal and signature. These are offline compatibility tests,
not live execution evidence. Hastra, WisdomTree and Plume keep their pre-launch gates;
Upshift and Perena remain unimplemented stubs. Hastra's absent legacy-ticket sentinel
is now readonly, so both par and optional DEX redemption transactions can compile.

## Read-only checks on Pay

The minimal integration retains server-generated RSA-4096 keys, CSR download, API user ID
connection, named vault selection and native SOL/USDC transfers. SDP does not create whitelist
entries, edit or publish Fireblocks policies, or automatically import Fireblocks contacts.
Customers manage their address books and transfer policies in Fireblocks. Previously imported
SDP contacts remain intact. The unused address-book and policy-proposal migrations are not
part of this release.

Selecting a destination checks its exact address, asset and network against internal and external
Fireblocks wallets. Only a successful lookup confirming absence shows the whitelist warning.
Pending and approved entries do not prompt. Sending uses the selected address, subject to
Fireblocks' whitelist resolution and the customer's workspace settings.

The recommended Fireblocks Editor API user cannot read active policies. Pay therefore shows
local, dismissible guidance to configure the API user's transfer policy, approvers and designated
signer in Fireblocks. SDP does not call the administrator-only active-policy endpoint or infer
that a policy is missing. Customers do not need to give SDP administrative access.

Each warning category has a “Don’t show again” action. The preference has no expiry and is stored
in this browser, scoped to the signed-in user, organization and project. It survives reloads and
sign-ins; clearing browser storage restores warnings. It neither changes Fireblocks policy nor
suppresses actual payment failures. No backend preferences or extra management permissions are
needed. If browser storage is unavailable, SDP reports that the preference could not be saved.

The internal destination check requires a signed-in human session, project context, exact wallet access and contact read
permission. Contact addresses are resolved on the server and compared with the selected address.
The former whitelist, policy-read, policy setup, draft and publish endpoints are absent, including for admins.

Request budget: a cold destination check makes two parallel GETs (internal/external wallets).
Its answer is shared for 30 seconds per Connection credential, asset and destination address, so
each distinct destination makes its own cold read. USDC adds one asset-catalogue GET on a cold
five-minute cache per Connection credential. Concurrent reads are shared and failed reads are
never cached. Automatic policy reads are removed: one fewer provider request per
cold policy check. Suppressed whitelist warnings skip their advisory checks; payment-time
validation remains active. These changes add zero Solana RPC calls.

## Submission recovery and access revocation

HTTP 400, 401, 403, 422 and 429 create refusals, and immediate terminal Fireblocks failures,
return `TRANSACTION_FAILED`. Retrying the same SDP key/idempotency key does not create a
second provider transaction. Fireblocks transaction creation uses the permanent `externalTxId`
deduplication mechanism, without an `Idempotency-Key` header; vault and asset creation use
separate stable idempotency keys.

An unknown submission is polled by its SDP transfer ID (`externalTxId`). For an unacknowledged
intent, two authenticated 404 lookups separated by at least 24 hours close it as failed. A
provider timeout or authorization error never counts as proof of absence. A transfer with a
known Fireblocks transaction ID is never failed merely because a later lookup returns 404.
There is no automatic replacement POST.

Operators should search Fireblocks by the `externalTxId` or recorded transaction ID, confirm the
source vault and destination, and inspect `fireblocks_transfer_submission_outcome_unknown`,
`fireblocks_transfer_status_unavailable`, `fireblocks_known_transaction_missing`, and
`fireblocks_unaccepted_transfer_expired` events. Errors include their sanitized name/code.
Repair expired credentials or connection access to resume reconciliation. Settlement mismatches
remain processing for investigation; never replace a payment while its outcome is unknown.
A newly initiated payment needs explicit user intent and a new SDP idempotency key.

The live runner's `status` mode reads the existing transfer directly from its receipt, including
when the source wallet is no longer in the operational wallet list. Receipt/key and exact intent
checks still apply. It skips execution eligibility and funding checks; `preflight`, `signer` and
`payment` retain them. Compared with the previous status command, this removes one SDP wallet-list
GET and one Solana `getMultipleAccounts` request; mainnet and confirmed-signature checks remain.

Pending native transfers are re-admitted by the recovery worker as the stored
initiating principal, using live status, actions, wallet scope, organization,
project controls and custody eligibility. A refusal is persisted before any
cancellation request and remains sticky if authority is restored. Connection
health checks and deployment release-channel restrictions are availability
failures: recovery retries them without recording refusal or cancelling.
Explicit wallet, connection or credential revocation still refuses admission.
A payment without a recorded principal is refused in every environment; the
audit actor is never a fallback authority.

`custody_proposals` owns provider progress, sticky authorization decisions and
recovery scheduling. The initiating principal and public status stay on the
payment. A Fireblocks-proposing payment and its proposal row are written in one
statement, so the payment never exists without its proposal. One shared reducer
selects transitions; versioned writes commit the proposal, payment projection,
audit and pending cancellation or alert together. Every lifecycle write locks
the payment before its proposal. A stale observation loses its version check and
cannot overwrite newer state.

The proposal starts unsent. The creator claims submission in its own
transaction, before any provider call, and can do so immediately. A crash before
that claim leaves an unsent proposal. Neither the worker nor a viewer read
observes an unsent proposal until two minutes after the payment was created;
after that, recovery observes it by `externalTxId`. Recovery never submits it
automatically. Unclaimed proposals use the same authenticated absence horizon as
ambiguous submissions.

Key revocation and member removal try to flag affected proposals in a
savepoint inside their database transaction. A failed wake rolls back only its
flags; authority withdrawal still commits, and the minute worker picks the
proposals up on its normal schedule. The error event
`proposal_recovery_wake_failed` records tenant scope and available SQLSTATE
without raw provider data. Ordinary recovery failures use the per-payment age
signal described below.

The dedicated `reconcile-custody-proposals` cron runs every minute,
claims at most 50 rows per environment and makes five concurrent provider calls.
Flagged revocations take priority with capacity reserved for ordinary progress.
Dashboard refresh has a separate 15-second throttle and cannot postpone worker
admission. Backlog, upstream timeouts and credential availability extend recovery
latency; a one-minute schedule is not a cancellation guarantee. HTTP handlers do
not run recovery. Provider webhooks are deferred.

**Remaining contract cleanup.** A later change will:

- Drop `fireblocks_signing_proposals` and its poll index.
- Drop `payment_transfers_legacy_proposals_idx` and
  `custody_proposals_legacy_unsent_idx`.
- Remove the legacy and Fireblocks-specific parts of the `custody_proposals`
  kind check.
- Replace the payment-status decision guards in `custody-proposal-ledger.ts`
  with proposal-phase gates, keeping payment updates as the public projection.

Recovery reads the proposal, validates its recorded account and intent, and
rechecks live admission while the provider reports a known cancellable state.
Cancellation reloads the account-bound credential and makes another bound detail
GET before one cancel POST. This catches credential, binding or provider-state
changes during admission and the durable cancellation write. Normal worker
observation adds one provider GET, zero Solana RPC; refusal adds at most one GET
and one POST in that pass. A competing status write can trigger one fresh recovery
pass, adding one observation GET. Continued contention preserves a priority wake
for the next tick; a losing observation is never replayed. Provider acknowledgment
remains `processing`; only a terminal provider outcome closes the payment. The
first cancellation attempt is immediate; a timeout or rejected cancel keeps the
durable refusal and retries no sooner than five minutes after the last attempt.
Observations continue every minute during that cooldown, including
completion-after-refusal alerts.
An acknowledged cancel is polled to outcome. Cancellation stages are explicit:
`cancel_requested` is in flight, `cancel_ambiguous` records an uncertain result,
and `cancel_declined` records a definitive decline. Retries after that decline use
`cancel_retry_requested` and `cancel_retry_ambiguous` to preserve the first-decline
audit. A committed integer `cancelAttempt` identifies each attempt independently
of its timestamp; timestamps record timing and enforce the cooldown.
Signed, broadcasting, cancelling and unfamiliar states are observation-only.

The first refusal, first cancellation request, first definitive decline,
cancellation acknowledgment and critical event acknowledgment each commit with
a system audit entry in the same database transaction. Ambiguous attempts do
not consume the first-decline audit; later declines keep that original marker
without appending another entry. Cancellation intent commits before provider
I/O. Cancellation results retry version conflicts against the same recorded
attempt without another provider call. Terminal outcomes and newer attempts win;
five consecutive write conflicts fail that recovery check. A failed audit write
rolls back its marker so recovery can retry. These intermediate events do not
close the original payment audit intent; only terminal settlement does.

A payment that completes after a recorded refusal emits the CRITICAL structured
event `fireblocks_transfer_committed_after_refusal`. The row remains an alert
outbox in `committed_after_refusal` until emission is acknowledged, including
completions first observed by a viewer. Acknowledgment moves it to
`refusal_alerted`; the query and partial index select by state, while `alertedAt`
records delivery time. The event requires an already-recorded refusal. Transfers
first observed outside the cancellable window remain observation-only; without a
prior refusal,
their completion raises no critical event even if the initiating principal was
revoked. Delivery is at least once: deduplicate on transfer ID. Configure on-call
routing for this event before rollout; this repository does not deploy that rule.
Monitor `proposal_recovery_unavailable` for stalled mitigation. Every ordinary
recovery failure emits this event, whether the rest of its page succeeds or fails.
It includes the environment, `pending_age_seconds` from the durable payment
creation time, and organization, project and transfer IDs. Ordinary row failures do not fail the cron;
selection and critical-alert delivery failures still do.

Route this event by environment and pending age before rollout, independently of
cron success. For example, select `pending_age_seconds >= 300` and deduplicate by
organization, project and transfer ID. A newly failed old payment can alert too.
Recovery cannot use a revoked provider credential; restore account-bound
read/cancel access or act directly in Fireblocks.

Native transfers can still execute after SDP access is revoked. Cancel pending
transfers from SDP or cancel/reject them in Fireblocks during incident response.
Cancellation races signing and broadcasting and cannot guarantee containment. See the
**proposed, not yet approved** [ADR 0007 exception](../decisions/0007-money-admission.md#proposed-exception-fireblocks-native-transfers-pr-2455).

Live-test receipts bind the payment to the SDP API key via a slow one-way fingerprint. Keep the
same key and receipt when retrying; a changed key or legacy unbound receipt is refused. The
result receipt stores only a validated SDP transfer ID, never a provider response or secret.

## Manual cancellation in SDP

Organization administrators can use **Wallets → Overview → Fireblocks approvals** for
both native transfers and sign-only requests. The internal dashboard list and cancellation
routes require `wallets.configure` and a human session; they are not public API-key routes.
Native cancellation uses the same pending statuses in the worker and dashboard,
including `PENDING_ENRICHMENT`.
Each cancellation validates project and wallet access before the shared required
`Idempotency-Key` step. Audit intent is written before provider cancellation.

Migrations 0247–0249 consolidate sign-only metadata into `custody_proposals`, alongside
native transfers. `kind = transfer` requires a payment; `kind = sign_only` forbids one.
A new sign-only row records its movement, request ID and original signing deadline before
the provider POST. It contains no payload bytes, keys or signatures. `signed` is terminal
for sign-only requests and never projects payment state or emits a committed-after-refusal
alert. Expiry, operator cancellation and request cleanup retain a sticky refusal.

SDP reads and writes sign-only state only in `custody_proposals`.
Recovery only reads and cancels; it never restores a caller or signs again. The initiating
principal for native transfer recovery remains on the payment.

Both kinds use the same reducer and versioned write path. The SDK's status hook and manual
cancellation claim serialize in PostgreSQL: if cancellation wins, a later signature cannot
be returned to an SDP broadcaster. If signature acceptance wins, cancellation cannot undo
it. Confirmed terminal statuses never regress to an older pending poll response.

Both cancellation paths resolve the retained credential and check the stored account,
connection, wallet, external ID, operation and asset before a cancel POST. Disabling
execution does not block cleanup, but a revoked provider credential still does. Unknown
provider outcomes remain pending; `success: true` from cancel is an acknowledgement, not
`CANCELLED`. A native TRANSFER can still execute during cancellation; its existing settlement
validation records the real result. No automatic replacement is submitted.

The dashboard approval list and the transfer response read Fireblocks status from the
proposal row. The list also reads worker cancellation attempts from that row;
manual attempts retain their existing timestamp. This adds one indexed DB read
per displayed native transfer, bounded at 20, and zero provider or Solana calls.

Request budget: each cancellation makes one status GET, at most one cancel POST and one
follow-up GET; zero Solana RPC. A competing unchanged status write permits one
extra status GET before cancellation. Further contention returns a conflict for
an explicit retry. The paginated list reads at most 20 pending proposals per
page, throttled to one status GET per proposal per 15 seconds across concurrent requests.
Terminal rows need no provider read. SDK tracking writes on status transitions, not each
identical poll. A poll claim records its time before the provider read, so a failed
read rotates the row behind other pending rows. List pages show the last known
status during provider outages. Historical
rows are paginated; a retention policy remains follow-up work.

## Scheduled reconciliation and metrics

`reconcile-fireblocks-proposals` is an independent, always-enabled 30-second cron,
registered separately for sandbox and production. It selects at most 100 pending
native TRANSFER and sign-only RAW/PROGRAM_CALL rows together, oldest `updated_at`
first, with five concurrent reads. A failed Solana settlement job cannot skip or
hold this registration. Dashboard and worker reads share the existing 15-second
per-row claim. Attempts rotate the queue even when credentials or provider reads
fail, and a terminal observation cannot regress a terminal row.

This job reads Fireblocks and persists status. It also requests cancellation for a
sign-only request after its recorded deadline or a previous cleanup/operator refusal.
The cancellation attempt is durable before the POST; an acknowledgement stays nonterminal,
and declined or ambiguous results retry after the shared five-minute cooldown. It never
signs, broadcasts, resubmits, or reconstructs a transaction from a sign-only row.
An approval after the synchronous request ended does not resume that request.
Native transfer approvals still have no maximum pending-approval age. The existing
recovery rule for a never-acknowledged native submission proven absent by two
24-hour-separated authenticated 404s is unchanged.

The initial operational target is **no pending row unvisited for more than 180
seconds**, per environment, under normal provider/database availability and up to
500 pending rows across both kinds. Previously, 50 native rows per minute meant
500 rows needed ten scheduled visits (about ten minutes), after the Solana work.
Now 100 rows per 30-second slot gives five visits (about 150 seconds plus the last
batch's provider latency). With five concurrent reads averaging at most one
second including credential/database overhead, a full batch takes about 20
seconds. Slow reads, overlap or a larger backlog can breach the target and alert;
this is a starting target, not a measured production SLO or a revocation guarantee.
The database regression visits 500 distinct old approvals in five passes with no
expiry and at most five reads in flight. Live p99 settlement latency is not yet
measured; no provider completion timestamp is inferred from proposal creation.

Each completed pass emits `sdp_api_fireblocks_reconciliation_tick` with:

| Field                                                | Meaning                                                                                                                                                                                                             |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `environment`                                        | Sandbox or production project environment.                                                                                                                                                                          |
| `pending`, `pending_transfers`, `pending_signing`    | Remaining rows, using exactly the candidate predicate. No pending-age cutoff.                                                                                                                                       |
| `oldest_unpolled_age_ms`                             | Time since the oldest pending row's last poll attempt, or creation when never polled; zero for an empty queue.                                                                                                      |
| `selected`, `polled`, `skipped`, `settled`, `failed` | Selected rows, completed provider reads, lost-claim/no-longer-pending rows, rows closed by observation (including failures/cancellation), and failed row attempts. Rows beyond the batch limit remain in `pending`. |
| `duration_ms`, `limit`, `concurrency`, `target_ms`   | Wall time and the operating bounds.                                                                                                                                                                                 |

A row failure also emits `sdp_api_fireblocks_reconciliation_failed` with a safe
proposal ID/error name/code. Other rows continue, then the job throws so its
`sdp_cron_run` is `error`. A candidate or aggregate-query failure emits no invented
zero backlog; cron errors and tick-absence alerts cover it. Polling age measures
attempts, so the failure alert must stay enabled alongside the age alert.

The companion `sdp-infra` change adds the **SDP Fireblocks reconciliation** Grafana
dashboard and stage/prod alerts: polling age above 180 seconds for a minute, failed
rows for a minute, and no tick for three minutes (separate sandbox/production
absence rules). Empty queues still emit ticks. Deploy the API worker before
activating these rules. Runbook:
[Fireblocks reconciliation](https://github.com/solana-foundation/sdp-infra/blob/main/docs/runbooks/fireblocks-reconciliation.md).

Request budget before/after: each visited row retains one wallet/credential
resolution and one Fireblocks GET; zero Solana RPC. Before this cleanup the status lane
made zero provider POSTs. An expired or cancelled sign-only request now adds at most one
cancel POST and a retained-credential resolution per eligible attempt; ordinary pending
and terminal reads add none. The worker caps the combined batch at 100 GETs, five in flight.
The post-run aggregate and per-row lookup, claim and status
writes stay scoped to the recorded environment and organization/project. Native wallet resolution
currently uses two owner queries plus one credential query; credentials keep their
existing Secret Manager read.

Native transfers persist their initiating principal. A separate one-minute
authority-recovery worker rechecks that principal and requests cancellation after
a refusal, prioritizing recorded key/member access changes. The 30-second status
job remains read-only; its request budget excludes that separate worker. Neither
job fabricates a revocation-latency metric or guarantees cancellation before
execution. Manual cancellation remains available.

## Program call rollout checks

Record workspace policy, signer configuration, approval after input blockhash
expiry, recovery by external id, cancellation and finalized execution in the
private release record. Validate fees and rent for ordinary, swap-funded and
queued-redemption transactions under the target policies before rollout.

## Stable-train requirements coverage

Scope reviewed against all 19 issues in **Fireblocks BYOK to stable** on 2026-11-12.
Coverage includes beta sign-only proposals, native-transfer authority recovery,
cancellation safeguards and docs. BYOK maturity stays beta; stable promotion and
the remaining launch gates require separate approval and operational evidence.

| Issue                                                     | Coverage in this change / remaining work                                                                                                                                                                                                                                                      |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [PRO-2342](https://linear.app/solana-fndn/issue/PRO-2342) | BYOK maturity stays beta in this change; managed maturity and manual organization enablement retained. Operational evidence, launch approvals and the stable promotion remain separate.                                                                                                       |
| [PRO-2475](https://linear.app/solana-fndn/issue/PRO-2475) | Per-proposal external IDs, timeout/abort cancellation, safe diagnostic IDs and tests for RAW and PROGRAM_CALL. Durable proposal-row/request correlation, manual cancellation and scheduled status recovery are included; recovery never resumes or broadcasts an abandoned sign-only request. |
| [PRO-2476](https://linear.app/solana-fndn/issue/PRO-2476) | Corrected base/default/capped signing deadlines and documented late-approval behavior.                                                                                                                                                                                                        |
| [PRO-2363](https://linear.app/solana-fndn/issue/PRO-2363) | Updated existing customer setup/rotation/teardown guide with program-call policies, approval deadlines, manual cancellation and cancellation limits; publishes with the beta channel. Annotated workspace screenshots remain outstanding.                                                     |
| [HOO-2478](https://linear.app/solana-fndn/issue/HOO-2478) | Existing policy-refusal normalization retained across the SDK upgrade; tests include PROGRAM_CALL and RAW. Pending/unknown/non-policy failures remain distinct.                                                                                                                               |
| [PRO-2356](https://linear.app/solana-fndn/issue/PRO-2356) | Design and operational boundaries documented above; manual enablement remains. The issue discussion records a STRIDE-session waiver; this change does not supply an independent security sign-off.                                                                                            |
| [PRO-2435](https://linear.app/solana-fndn/issue/PRO-2435) | Bounded sign-only requests, the shared native-transfer waist, durable native proposal state and authority recovery included. Generic durable async signing and recurring workflows remain separate.                                                                                           |
| [PRO-2474](https://linear.app/solana-fndn/issue/PRO-2474) | Mocked regressions and a manual sandbox matrix provided; live cancellation/lookup/blockhash evidence remains outstanding.                                                                                                                                                                     |
| [PRO-2466](https://linear.app/solana-fndn/issue/PRO-2466) | Direct-transfer-only API restriction deliberately excluded: it conflicts with this branch's arbitrary stable proposal scope.                                                                                                                                                                  |
| [PRO-2467](https://linear.app/solana-fndn/issue/PRO-2467) | Direct-transfer-only dashboard filtering excluded for the same reason.                                                                                                                                                                                                                        |
| [PRO-2468](https://linear.app/solana-fndn/issue/PRO-2468) | Native transfers persist the initiating money principal; recovery restores only that recorded principal.                                                                                                                                                                                      |
| [PRO-2469](https://linear.app/solana-fndn/issue/PRO-2469) | The one-minute authority worker re-admits pending native transfers and requests cancellation after refusal. Status-only polls never restore execution authority.                                                                                                                              |
| [PRO-2470](https://linear.app/solana-fndn/issue/PRO-2470) | Key/member authority withdrawal durably prioritizes proposal recovery. Queues and provider delays prevent an immediate-cancellation guarantee.                                                                                                                                                |
| [PRO-2471](https://linear.app/solana-fndn/issue/PRO-2471) | Independent 30-second, per-environment status lane for both proposal kinds, with batch limit 100 and concurrency five. Native authority recovery has its own one-minute registration.                                                                                                         |
| [PRO-2472](https://linear.app/solana-fndn/issue/PRO-2472) | 180-second polling-age target, backlog/age/duration/outcome metrics and companion dashboard/alerts included. Live p99 settlement measurements and revocation-to-cancel metrics remain outstanding.                                                                                            |
| [PRO-2473](https://linear.app/solana-fndn/issue/PRO-2473) | Pending-approval expiry remains deliberately omitted, including the proposed seven-day limit.                                                                                                                                                                                                 |
| [PRO-2364](https://linear.app/solana-fndn/issue/PRO-2364) | Policy-absence detection, audit and alert remain outstanding. Editor credentials cannot read active policies; a dismissible reminder is not detection.                                                                                                                                        |
| [PRO-2365](https://linear.app/solana-fndn/issue/PRO-2365) | Dependency-register verification, sandbox/production workspace setup and contacts require operational follow-through.                                                                                                                                                                         |
| [PRO-2422](https://linear.app/solana-fndn/issue/PRO-2422) | Already Done; issue discussion says KYB is not required. No code change.                                                                                                                                                                                                                      |

The existing native-transfer admission exception still needs its named review under
[PRO-2368](https://linear.app/solana-fndn/issue/PRO-2368). Beta publication is not evidence
that the outstanding operational or security requirements have been satisfied.

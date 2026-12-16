# Async custody execution

SDP uses **sync** for build → custody signature → signed bytes returned to SDP →
SDP sponsorship/submission. **Async** retains a durable provider request while
approvers decide. Fireblocks uses provider-owned async submission: SDP builds the
instructions, and Fireblocks owns signing, nonce management, fees and broadcast.

`CustodyRuntimeTargets` is the authorization and account-resolution boundary for
both modes. `supportsSynchronousSigning` controls the signer and sponsor waists;
`supportsAsyncTransactions` exposes async execution. Fireblocks allows the latter
and refuses the former for both Managed and BYOK wallets. Sandbox permits either
custody mode; production permits BYOK only. That setup policy does not require a
different execution protocol on devnet.

## Privy quorum wallets

Privy BYOK wallets marked `approval_required` use an RPC intent for Earn. The
wallet pays its own fees. The provider receives the unsigned transaction with
the execution ID as `reference_id`. Safe Proxy checks the live wallet, owner
quorum, signer and cluster and strips the SDP binding. It permits only
`signAndSendTransaction` on this intent route. The caller cannot authorize it.

After a lost response the worker searches the bound wallet's RPC intents by
reference. Once the ID is known it reads that intent directly. It checks
wallet, network, method, reference and original bytes before accepting a
signature. The finalized message may refresh its recent blockhash. The payer,
account roles, instruction order and instruction data must still match. No
nonce instruction or additional fee instruction is authorized.

Individual approval payments use transfer intents and their own settlement
checks. They share the Privy approval inbox with Earn.

## Privy direct signing

For customer credentials, Safe Proxy gates the actual RPC endpoint independently
of the API's wallet mode. It reads the live wallet and its one Solana policy
before each direct transaction signature. An owner, additional signer, unbounded
allow rule, unsupported rule or failed read prevents submission. Message signing
cannot prove a transaction bound and is refused. No policy read is forwarded
to callers. The hourly observation is advisory and cannot authorize dispatch.

The provider enforces the policy on the signed instructions. The accepted
[transfer limits](../../apps/sdp-docs/content/docs/wallet-operations/index.mdx#direct-signing-in-privy)
bound each instruction separately. A wallet without an explicit mode has the
same checks. An arbitrary Earn program cannot prove its internal value movement
from these fields and needs the approval flow. Managed signing is unchanged.

## Launch scope

Earn's durable operations drive the new execution capability, including deposits,
withdrawals and queued withdrawal actions. Existing BYOK native transfers retain
their separate provider-built flow. The sync ban applies to every Fireblocks
wallet, including Managed devnet wallets.

Legacy transfer batches, recurring payments, Issuance, DvP and privacy workflows
that require an immediate custody signature explicitly refuse Fireblocks until
their domain workers adopt the async capability. Managed native payments also
refuse the old signer route. These refusals are the accepted launch scope;
Private Channels withdrawal signing is deferred and does not block launch.

## Responsibilities

| Layer                                          | Owns                                                                                                                                                  |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider definition in `@sdp/custody`          | Request format, status translation, cancellation and validation of permitted message transformations.                                                 |
| Custody client                                 | Admission hook, bounded individual HTTP requests, error attribution and call logging. It never waits through an approval window.                      |
| `CustodyRuntimeTargets.asyncTransactionHandle` | Exact wallet, purpose, entitlement, fresh principal admission and immutable Managed/BYOK account binding. Credentials do not escape.                  |
| Async repository/executor                      | Immutable execution identity, claim before create, compare-and-set progress, recovery reads and cancellation.                                         |
| Module operation worker                        | Economic intent, original principal, scheduling, domain admission/reservations and settlement projection. Earn's existing worker drives its requests. |

`reconcile-operations` wakes the existing operation dispatcher every two seconds per environment. It resumes each open request under the recorded principal and checks its ledger status before acting. Outages leave the original execution available for recovery.

The generic ledger, account envelope and worker use custody-provider identifiers
and phases without a Fireblocks branch. `PROGRAM_CALL`, `SOL`/`SOL_TEST`, the nonce
flags and provider status words stay in the Fireblocks adapter. A regression runs
the same executor with a different custodian adapter.

## Durable identity and races

`custody_async_transactions` holds one tenant/project/environment-scoped external
identity per economic attempt. The provider receives its generated row id as its
permanent external id. Its fingerprint binds the message without the replaceable
input blockhash; instructions, accounts and payer remain immutable.

The ledger uses one status to determine whether a worker may send, stop or observe a request.

| Status                   | What the worker may do                                                                                                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepared`               | Claim the reservation once. A different payload under the same identity fails before another provider call.                                                                                    |
| `claimed`                | Resolve credentials and check the vault without holding the operation lock. A one-minute preflight lease limits how long an abandoned claim can stay open before recovery closes it as unsent. |
| `dispatching`            | The owner has committed the right to send one POST. Recovery must look up the original identity, even after a crash between commit and send.                                                   |
| `pending` or `executing` | Poll the provider. Request best-effort cancellation only while the provider permits it.                                                                                                        |

The custody client's `beforeAsyncCreate` hook moves `claimed` to `dispatching`
after live admission and the deadline check. In one short transaction, the
worker checks its operation lease and cancellation under the operation lock,
then compares the ledger status and version. It releases the lock before the
POST. A worker that loses the claim cannot send. Cancellation before dispatch
ends the operation as `cancelled`. A failed or abandoned preflight reports
`CUSTODY_NOT_SENT`. After dispatch, recovery follows the original request.

- Once create may have started, a crash, timeout, malformed reply or 5xx can mean
  acceptance: recovery reads the original external id and never repeats the create.
  Missing lookup plus elapsed time, even past a grace period, cannot prove nonexecution.
  These ambiguous requests retain their exposure and credential holds for investigation.
- A definite pre-create refusal ends execution. Cancellation or failure is
  recorded only from a normalized terminal outcome.
- Request timeout and input-blockhash expiry neither revoke accepted execution
  nor authorize a replacement. Cancel acknowledgement is not cancellation.
- Before create the worker checks permission and deposit eligibility. During
  approval it rechecks permission alone. A refusal prompts best-effort cancellation.
  The attempt retains the first refusal independently of later polling errors so
  a late execution still triggers an alert. Only an owner's cancellation sets
  `cancelRequestedAt`. Settlement tracking continues after either event.

Earn reserves deposit exposure in the execution-reservation transaction, under
the same per-vault lock as ordinary deposit writes. The exposure function counts
live reservations. Recording the movement replaces its reservation in the same
transaction; failure/cancellation releases its exposure. Exits do not acquire a
deposit gate.

## Approval deadlines and cancellation

Every async program-call workflow supplies an absolute approval deadline. Earn starts
the clock at accepted submit and allows 24 hours, or five minutes for a swap-funded
deposit. The custody row stores the deadline at reservation. Restarts, polls and
cancel attempts preserve it. An unreadable acceptance time prevents execution.
A worker skips new execution after the cutoff. The custody client also checks before
dispatching the create, including after any read-only vault preflight.

Cancellation is available on prepared and claimed work and while approval is
pending. A transient read failure retains an open approval prompt only for
the same pending provider identity before its cutoff.

On the first reconciliation at or after the deadline, SDP asks the provider to cancel
a known cancellable request. Pending, executing and uncertain submissions remain open
until a terminal provider outcome. A cancellation request immediately replaces the approval
prompt with a wait and wakes reconciliation. A durable claim serializes cancel POSTs;
acknowledged requests are only polled, and declined or ambiguous attempts retry at least
five minutes apart. A cancel acknowledgement or elapsed time cannot
release exposure or authorize a replacement. A late successful execution follows the
usual finalized receipt verification and accounting path.

Fireblocks owns nonce allocation and advancement. SDP requests best-effort
cancellation through the provider API and follows the reported outcome.
[Fireblocks cancellation API](https://developers.fireblocks.com/api-reference/transactions/cancel-a-transaction).

Depending on the workspace's designated signer, Fireblocks offers an optional API
Co-signer Callback Handler to approve or reject before signing. SDP does not implement
or require it.
[API Co-signer architecture](https://fireblocks.readme.io/docs/cosigner-architecture-overview).

## Evidence and submission ownership

Provider `COMPLETED` is a provider observation. SDP also reads successful finalized
chain evidence. The adapter checks the result against approved instructions.
Automatic verification requires Fireblocks' leading nonce instruction and the
approved fee payer. Compute-budget instructions may change. Value-bearing
instructions, accounts and roles must match in order. Extra required
signatures are refused before create because lifetime replacement invalidates them.

Finalized bytes, execution height, slot and block time are cached for accounting only.
Queued redemptions reuse this verified creation evidence; they still read current closure
history before reclaiming a request address. This removes one redundant finalized
`getTransaction` per async creation/recovery and avoids dependence on pruned creation history.
The initial receipt verification uses one transaction read and one inclusion-block read;
cached verification uses neither. A current redemption release retains the event
logs on the first finalized read, saving a second transaction read at settlement.
Missing required timestamps and missing or empty required event logs stay retryable.
Live closure-history reads remain necessary.

The handoff transaction records verified chain finality alongside the movement or
queued action. It needs no additional RPC call. A provider order remains confirmed
until its own settlement evidence arrives. A finalized queue creation lets the
payout worker track the request while the payout is still pending. Neither path
depends on signature history remaining available.

During a rolling deploy, the database requires a matching custody transaction
reference for terminal writes before handoff. A verified redemption release
remains protected until settlement. A disputed release stays open for investigation
so an older worker cannot cancel the historical request or restore its lease.
For missing signatures, each recovery batch checks provider ownership once and
looks up legacy source wallets in one query. Provider-owned signatures never
expire by block height. Legacy async-only wallets cannot rebroadcast.
Legacy validators still receive the prepared build's original block-height cutoff;
execution height is stored separately. Neither height is an approval deadline
for the durable request. Recovery checks async signature ownership before any
local resubmission. Kora is never part of this path.

Existing sign-only requests are recovery-only: read/cancel the original request,
withhold late signatures and never replace unresolved work. Sync-only endpoints
reject async-only wallets with `BAD_REQUEST` and
`details.reason = async_custody_required`. Private Channels withdrawals target a
separate gateway chain; their signing migration is outside this launch.

## Adding another async custodian

Follow [the custody provider guide](../../.agents/skills/integrate-custody-provider/SKILL.md)
for credentials, registration and definitions. Implement `asyncTransaction.create`,
`read`, `cancel` and `verifyExecution`, declare the shared capabilities, and supply
the provider's status translator and `additionalTransactionBytes` allowance.
Earn includes that allowance in its existing compact-route retry before simulation;
the custody client checks it again before create. Fireblocks reserves 204 bytes for nonce
accounts, a possible distinct nonce-authority signature and encoding overhead.
This reserves packet space only; SDP neither creates nor manages the nonce.
An uncompressed composed plan can fit an ordinary transaction and still fail this
provider allowance. It must be compacted or refused before approval; tests must not
declare it compatible just because the original packet fits.
The create request budget stays one vault-address GET and one POST. Moving the
dispatch fence adds no Solana or provider RPC; an oversized input makes neither call.
Account binding, durable identity, Managed/BYOK
routing, error handling and operation scheduling are reused.

Submission ownership stays explicit. This `asyncTransaction` contract covers
provider-submitted transactions. A provider that only returns a late signature
must not claim it submitted the transaction; sign-only proposals remain a
separate contract rather than an implicit fallback.

No public route is promoted. The externally committed execution boundary is
recorded in [ADR 0007](../decisions/0007-money-admission.md).

## Shared driver and Payments adoption

`services/custody/signing/async-operation-execution.ts` drives the request lifecycle.
Its module hooks supply `admit`, `reserve`, `settle`, `refuse` and transactional terminal
`finish`. Earn owns its queued-request lease cleanup in that hook. Earn supplies
eligibility, vault exposure, queued-withdrawal leases and domain accounting.
The shared driver owns lookup snapshots, the atomic operation-attempt fence,
provider progress, cancellation, approval deadlines and uncertain-create recovery.

Adoption has an architectural prerequisite: this driver currently requires
`OperationClaim`, operation attempts, the recorded principal and the operations
submission/cancellation fence. Neither Payments batch execution nor recurring
collections currently satisfies that contract. First migrate each flow onto the
operations framework, or extract and test an equivalent shared fence interface.
Then explicitly admit its movement in `ASYNC_EXECUTION_MOVEMENTS`; that set contains
only Earn movements in this launch. Implementing hooks alone does not enable Payments.

After that prerequisite, transfer batches use one immutable execution per batch
transaction. Their reserve hook must freeze recipients and amounts, reserve the
payment budget, and commit batch ownership before provider submission. Their
settle hook records each verified transfer exactly once, including partial-batch
outcomes. Cancellation operates on each pending execution.

After the same operations/fence migration, recurring payments use one execution per
collection occurrence.
Freeze its amount, mint, recipient and subscription version in the reservation.
Use the earlier of the collection terms' expiry and its declared maximum age.
Changing a subscription stops future occurrences and requests best-effort
cancellation of open occurrences. A late verified collection still belongs to
its original occurrence. Cancellation and authority-revocation transactions
need their own exit movement and durable execution.

Adoption should reuse the request driver and expose provider-pending status and
cancellation in each module's activity rows. Schedules, budgets and settlement
stay with Payments. This PR enables Earn and retains the previously agreed
explicit refusals elsewhere.

## Rollout and recovery

An attempt records `execution_lane` explicitly. The async lane also writes the
existing dispatch and observation fences inside the reservation transaction.
Database guards prevent an older worker from adding a sign-only binding or
ending open provider work as an expired synchronous transaction. Once execution
is verified and matching non-custody `resource_ref` values are committed on the
attempt and operation, the domain worker owns later settlement outcomes. A queued
withdrawal can then end cancelled or superseded while its creation transaction
stays completed and verified. Unverified execution and verified execution awaiting
that handoff remain protected. A rollback can stall open work. Restore the
async-capable worker to resume accounting.

Stored `sign_in_provider` JSON omits `expiresAt` for previous strict readers.
Clients negotiate `sdp-operation-features: custody-deadline` on GET to receive
the field. The dashboard client opts in and the proxy forwards only that explicit request. The browser renders the deadline in the member's
locale/time zone. Negotiated instruction text omits the duplicate UTC cutoff; legacy
readers retain it in prose. Browser CORS permits the negotiation header.
Old and new readers can overlap during deployment.

A finalized execution that fails instruction, payer, lifetime or fee verification records
`refused` and emits `sdp_api_custody_async_verification_refused` at fatal severity.
Its operation stays in `settling` with any exposure and withdrawal lease held.
An Earn trigger on the release build records its required completion reference
and readiness on the attempt. The shared operation guard checks those fields
without querying Earn tables. Older workers cannot end a dispute or finalize
a verified current release without the matching finalized handoff.
A finalized on-chain failure records `failed` and releases pending exposure.
The same verification rule applies to fees outside the allowed range.

PDA leases survive approval expiry until authoritative nonexecution or request
recording. Postgres protects the reservation and PDA lease from older cleanup
workers. A pending creation cannot be claimed as a cooldown. A provider request
to recover expired solver escrow reserves the request row before dispatch.
A disputed landed release blocks both PDA reuse and historical financial writes
until reconciliation. Explicit nonexecution releases the corresponding hold.
Connection deactivation has a database guard while async work is unresolved, so
a previous secret-retirement worker cannot destroy the recovery credential.
Terminal operation transitions release eligible leases in the same transaction. Pending deposits and unrecorded successful receipts suppress earned
amounts. Repeat deposits without a build position id resolve their canonical
wallet/vault position for this hold. Proven on-chain failures stop suppressing them.
Position fee-sponsorship projections follow the same custody capability as the fee
waist: a Fireblocks vault pays its own SOL fees even on an eligible strategy.

The worker re-reads open work about every two seconds for the first two minutes.
Unchanged provider approval waits then back off from 15 to 60 seconds. Other
unchanged waits back off to 300 seconds. Worker availability, backlog and
provider responses also affect latency. Open work past its deadline emits
`sdp_api_custody_async_overdue`. If a dispatch still lacks a provider result
five minutes after the approval deadline, the worker flags it for investigation,
directs the caller to support and keeps reconciling the original reservation.

Follow the [audited operator procedure](../ops/fireblocks-byok.md#resolve-a-held-earn-execution)
to resolve a missing dispatch or a refused receipt. Missing dispatch review
adds one external-ID lookup and zero chain reads. Receipt review adds one
finalized transaction read and, for a reviewed landed effect, one block read.
It never creates, signs or resubmits. A changed payer or recent blockhash
requires explicit acknowledgement alongside the actual fee. The approved
instructions and authority must still match. Any overlap with the approved
instructions blocks a no-effect decision, even if other instructions or
privileges changed. An unreadable comparison leaves the holds in place.
Only a verified receipt returns to normal Earn accounting. A confirmed
no-effect decision releases holds transactionally and retains the disputed
signature and the reason for the decision.

## Legacy obligations at rollout

The launch owner confirmed that Fireblocks has held no mainnet funds for these
SDP flows yet. The agreed launch keeps the explicit legacy refusals.
Before enabling this revision, the release operator must confirm that no
Fireblocks recurring delegation or funded DvP escrow needs an SDP exit.
Record the time, environment and result with the release. Recheck immediately
before enabling the feature so a later legacy request cannot invalidate it.

Use the production candidate queries in the Fireblocks runbook, inspect any
matching on-chain accounts, and reject or cancel pending legacy program-call
approvals. If an obligation exists, drain it with the currently supported flow
before enabling the sync ban, or hold rollout until its async exit is available.
A zero SDK transaction history alone does not establish that an escrow or
delegation is empty.

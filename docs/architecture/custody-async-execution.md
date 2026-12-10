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

`reconcile-operations` wakes the existing operation dispatcher every two seconds per environment. Its fenced claims and recorded-principal recovery drive prepared, submitting and provider-pending requests. Outages leave the original execution available for recovery.

The generic ledger, account envelope and worker use custody-provider identifiers
and phases without a Fireblocks branch. `PROGRAM_CALL`, `SOL`/`SOL_TEST`, the nonce
flags and provider status words stay in the Fireblocks adapter. A regression runs
the same executor with a different custodian adapter.

## Durable identity and races

`custody_async_transactions` holds one tenant/project/environment-scoped external
identity per economic attempt. The provider receives its generated row id as its
permanent external id. Its fingerprint binds the message without the replaceable
input blockhash; instructions, accounts and payer remain immutable.

- Concurrent identical requests share the unique reservation. Only one wins the
  `prepared → submitting` claim and may create at the provider.
- A different payload under that identity fails before another provider call.
- A crash before the claim leaves prepared work. A crash after the claim, timeout,
  malformed reply or 5xx can mean acceptance: recovery reads the original external
  id and never repeats the create. A missing lookup stays open.
- A definite pre-create refusal ends execution. Cancellation or failure is
  recorded only from a normalized terminal outcome.
- Request timeout and input-blockhash expiry neither revoke accepted execution
  nor authorize a replacement. Cancel acknowledgement is not cancellation.
- The worker re-admits the original actor. After refusal it observes and may
  request cancellation of a known cancellable request. A racing successful
  execution is still accounted for.

Earn reserves deposit exposure in the execution-reservation transaction, under
the same per-vault lock as ordinary deposit writes. The exposure function counts
live reservations. Recording the movement replaces its reservation in the same
transaction; failure/cancellation releases its exposure. Exits do not acquire a
deposit gate.

## Approval deadlines and cancellation

Every async program-call workflow supplies an absolute approval deadline. Earn starts
the clock at the accepted submit and takes the earlier of the reviewed terms' expiry
and its maximum age (24 hours, or five minutes for a swap-funded deposit). The custody
row stores the deadline at reservation. Restarts, polls and cancel attempts preserve it.
A worker skips new execution after the cutoff. The custody client also checks before
dispatching the create, including after any read-only vault preflight.

On the first reconciliation at or after the deadline, SDP asks the provider to cancel
a known cancellable request. Pending, executing and uncertain submissions remain open
until a terminal provider outcome. A cancel acknowledgement or elapsed time cannot
release exposure or authorize a replacement. A late successful execution follows the
usual finalized receipt verification and accounting path.

Fireblocks owns nonce allocation and advancement. SDP does not track the nonce-account
address separately, extract it from provider metadata, or send nonce invalidations.
Verifying the nonce instruction in a landed transaction establishes what executed.
SDP has no independent on-chain proof that cancelling a pending request made signed
bytes unusable. A final cancellation is the provider's verdict.
[Fireblocks cancellation API](https://developers.fireblocks.com/api-reference/transactions/cancel-a-transaction).

Depending on the workspace's designated signer, Fireblocks offers an optional API
Co-signer Callback Handler to approve or reject before signing. SDP does not implement
or require it. Fireblocks has no atomic broadcast-time SDP admission check in this flow.
[API Co-signer architecture](https://fireblocks.readme.io/docs/cosigner-architecture-overview).

## Evidence and submission ownership

Provider `COMPLETED` is a provider observation. SDP also reads successful finalized
chain evidence. The adapter checks the result against approved instructions.
Fireblocks may add its first nonce instruction and alter compute-budget
instructions; value-bearing instructions and fee payer must match. Extra required
signatures are refused before create because lifetime replacement invalidates them.

Finalized bytes are cached for accounting only. The observed finalized
nonce-consumption height gives legacy accounting an upper bound on usability,
not an approval deadline. Recovery checks async signature ownership before any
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
the provider's status translator. Account binding, durable identity, Managed/BYOK
routing, error handling and operation scheduling are reused.

Submission ownership stays explicit. This `asyncTransaction` contract covers
provider-submitted transactions. A provider that only returns a late signature
must not claim it submitted the transaction; sign-only proposals remain a
separate contract rather than an implicit fallback.

No public route is promoted. The externally committed execution boundary is
recorded in [ADR 0007](../decisions/0007-money-admission.md).

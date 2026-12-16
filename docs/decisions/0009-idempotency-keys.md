# 0009. One Idempotency-Key middleware

Date: 2026-10-08
Status: Accepted for the core (HOO-1918 PR 1). PR 2 makes first-party clients send keys; PRs 3–5
apply the step to routes.

## Context

`Idempotency-Key` is optional on every `/v1` route. In the `stable` modules, only transfers and
transfer batches act on it. Each module that does handle keys has its own implementation:
- Payments, issuance, DvP, Earn and private channels each keep a keyed row with a hand-written
  fingerprint.
- A key reused with a different request returns 409.
- A replay of a failed request returns 200.
- Recurring payments have no key handling at all.
- Key scope differs by module: org, project, or project without the org.

SDP launches on mainnet on Nov 2 with keys required on the routes that move money (HOO-1918).

## Decision

One route step, `idempotent({ key })` in `apps/sdp-api/src/middleware/idempotency.ts`, backed by
one table, `idempotency_keys` (migration 0133). It follows three sources:
- [draft-ietf-httpapi-idempotency-key-header](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/)
  for the header and the 400/422/409 codes.
- [Stripe](https://docs.stripe.com/api/idempotent_requests) for snapshot replays, 24h retention,
  `Idempotent-Replayed`, and refusals that occupy nothing.
- Brandur Leach's [Postgres design](https://brandur.org/idempotency-keys) for the locked key: a
  lease plus a claim token, compare-and-swapped on every write.

**Scope.** Organization, project, and operation. Every keyed route runs under project context, and
the step refuses to run without it (`project_id` is NOT NULL). The operation is the HTTP method
plus the Hono route pattern, read with `routePath(c)`, so it needs no shared vocabulary that could
drift from `OPERATION_TYPES`.
- The step must sit in a route's own chain. It throws if the pattern is a `use("*")` wildcard.
- Renaming a path resets that route's keys, which is acceptable with 24h retention.

**Fingerprint.** SHA-256 over canonical JSON (keys sorted by code unit) of the parts below. The
credential is recorded on the row and compared in plain text rather than hashed:
- the operation, path parameters, query parameters (repeated values in order) and the body as the
  route's validator left it (defaults applied, values normalised), so two spellings the schema
  treats as one request match;
- the credential (API key id or user id), so another credential reusing the key gets 422 and
  never reads a response produced for it. A rotated API key is a new credential, so a same-key
  retry after rotation gets 422. The domain row is found by a record key derived from the key, the
  organization, the project and the credential (`getIdempotencyRecordKey`), so another credential
  never reads it, and a retry under a new key is a new request: after a rotation, read the resource
  with GET to learn whether the original request ran before sending it again.

A route can pass `canonicalize` where two spellings mean one request: unordered batch recipients,
and decimal amounts (`"1.0"` and `"1"`) on the money routes.

**Order.** Authentication → project context → `requirePermissions` → Allowed Operations →
validation → **`authorize`** → **this step** → replay from the domain row → admission → handler.
- **Authorize, then dedupe.** `authorize(fn)` (`middleware/authorize.ts`) checks that the caller may
  act on every resource the request names, in tenant scope, and hands what it loaded to the
  handler. It runs before this step, so a replay passes exactly the checks a new request passes,
  and nothing after this step checks access. The step refuses to run (500) on a route without an
  earlier `authorize` or `authorizeNone(reason)`; the stable route inventory pins every
  `authorizeNone` with its reason.
- **Access, never state.** `authorize` answers "may this caller act on these resources?" (an API
  key bound to the wallet, a schedule in the caller's project). A wallet-scoped key's bindings come
  from authentication, which reads them in its one uncached statement on every request (HOO-2048),
  deactivated wallets kept; `authorize` checks them synchronously against `getAuth(c)` and never
  re-reads them, so the replay of a request whose wallet was deactivated since is not refused.
  Every id the request names (a counterparty account, a ramp deposit, a custody wallet) is
  looked up in the project here, whatever its status, so a wrong id is never stored as a 404 for
  24 hours. State ("the wallet is active", "the schedule is active") stays in the handler. A state
  check before this step would refuse the retry of a request that succeeded (the schedule is
  active because the first activate worked) instead of replaying its stored answer. A credential
  narrowed since the original request gets 403; one narrowed in a way that still covers the
  resource gets the replay.
- **State refusals are stored.** A refusal the handler raises from state (an inactive wallet, an
  archived counterparty or counterparty account) is a 404 stored under the key for 24 hours, on
  purpose: the same request gets the same answer, and a request that should run now uses a new
  key.
- **Validation runs first** because a 400 is never stored: an invalid request claims nothing.
- A replay is not admitted again, because it isn't a new movement. Replay from the domain row also
  runs before admission, so a request that already ran is answered from its row even when
  admission would now refuse new work.
- Edge refusals deliberately run before replay, and that stays. Once an organization is deleted or
  loses production access, a same-key retry of a request that already completed is refused, not
  replayed: 401 when the organization (or its API key) is gone, 403 when it lost production access.
  A revoked organization is not special-cased to read status, and every new attempt is refused
  too, so nothing can pay twice. Do not move replay ahead of authentication or project context.

**Two layers.** This step is HTTP idempotency: one attempt per key, a stored answer for 24 hours,
and a guard against concurrent duplicates. It does no foreign dedupe. The route's domain row is the
recovery point:
- it is written under a **credential-bound record key** (`getIdempotencyRecordKey`: SHA-256 over
  the scope, organization, project, credential and key, as `deriveProviderRequestId` derives), never
  the raw client key. Past the key record's 24 hours the row is what answers a retry, and a replay
  only ever goes to the original credential, so another credential in the project sending the
  same key runs as a new request;
- it is written under its own unique key before anything is signed or sent, the signature and
  blockhash window are saved before broadcast, and the outcome is recorded before this step saves
  the response;
- a provider call carries a request id derived from the key, so the provider dedupes the retry;
- the reconciler settles unsettled rows from the chain; it never reads keys.

`replayFromRecord(find)` (`middleware/movement-steps.ts`) is that recovery point's step. Its finder
looks the row up by the record key and returns it with the fingerprint the row recorded
(`getIdempotencyFingerprint`). Another fingerprint is 422 `IDEMPOTENCY_KEY_REUSED`; a matching one
is answered from the row, marked `Idempotent-Replayed: true`, and stored under the key whatever its
status. A handler that wrote its row calls `markIdempotencyCommitted(c)`, so a 400 or 409 it raises
after that point is stored too: the request changed something, and its retry gets the same answer.

Server errors still follow the route's `serverErrors` policy. A `rerun` route
recovers its committed row on a same-key retry instead of caching a transient
5xx. Earn operation routes opt into `committedServerErrors: "store"` so an
accepted request replays its exact answer; GET supplies the current operation.

A takeover (a retry after the original's lease ran out) **never resumes** the earlier attempt. The
handler finds its row by key and answers from it; the reconciler settles or fails what the crashed
attempt left. Every handler on a `rerun` route is therefore re-entrant: a retry after a crash at any
point finds its row and never signs or sends twice. Unlike Brandur's design the recovery point lives
on the domain row, not the key row, because domain rows outlive the key's 24 hours and the
reconciler works from them.

A transfer batch commits its row and its recipients before any chunk, and each chunk commits its
transfer row and recipient links before it broadcasts. So a recipient still pending with no
transfer row was never sent. The record finder answers a batch as it stands and never settles it,
since the request that wrote it may still be running under another key (below); the
pending-transfers job fails a batch's unsent recipients once it is over an hour old. Neither resumes
or re-sends: a recipient with a transfer row is settled from that row as before.

The key dedupes one request; a batch's `externalId` dedupes the payout run (HOO-2335, SDP-021
SA-2). `externalId` is required on create, and a batch is recorded under its run's key, derived
from the project, source wallet and `externalId`, instead of the credential-bound record key: the
HTTP key step is unchanged, only the row's identity is. So `replayFromRecord` finds the run under
any key, before admission: the same request from the same credential is answered with the batch
as it stands (never settled there, since its own request may still be running), and any other
gets `409 TRANSFER_BATCH_RUN_EXISTS` with the batch's id, unstored. The batch key index
(migration 0026) lets one of two concurrent sends win, so no migration was needed; SDP had no
live batches when this shipped, so there is no older row keyed any other way. The guard protects
only callers who send the same value on every attempt at a run, which is why the docs say to
derive it from the caller's own data and never generate it at random.

A partial failure is finished with `POST /transfer-batches/:batchId/retry` (HOO-2343), not a resend.
It sends only `failed` recipients, which were definitely not paid. Before it sends, it claims them
back to `pending` with no transfer under the batch lock, all or nothing, so a concurrent retry gets
409. A chunk links a recipient only while it is still pending with no transfer, so a recipient that
another writer failed or claimed first rolls the chunk back before it is sent. The claim writes a
`payment_transfer_batch_retries` row under the retry's record key in the same transaction (migration
0192), so the route runs like create (`serverErrors: "rerun"`, `recovery: "record"`): a rerun after a
5xx or a takeover is answered from that row with the batch as it stands, and claims nothing again.
It pays the address each recipient recorded, and refuses (409) if the account now holds another. The row also
records the failed chunk transfers the claim unlinked, so batch responses keep listing every chunk
`transactionCount` counts.
Unsent recipients age by their own last write, not the batch's: the stranded-batch job and the
create takeover fail only recipients no live request can still be sending, so a retry's fresh claim
on an old batch is left to it. Each recipient also records the lastValidBlockHeight of the attempt
that wrote or claimed it (every chunk of an attempt shares one blockhash and is never re-signed).
Once the chain passes it, nothing that attempt built can land, so the job fails it in minutes, and
a resend of a run found under another request's key settles it the same way (one block-height
read; the hour remains the fallback). The chunk link's compare-and-swap is what makes any of this
safe: a recipient is linked before broadcast or failed, never both. Each attempt also owns the recipients it
wrote or claimed (`attempt_id`), and a chunk links or fails only its own attempt's: an older attempt
that finishes late never takes or fails a recipient a newer retry has claimed.

Recurring payments carve this out: their cron resumes and completes a half-finished row (an
`activating` or `canceling` schedule, or a collection in flight) from the signature
its attempt recorded; it does not fail the row. Every step saves its signature and its blockhash's
last valid block height before broadcast, so a run that resumes a step an earlier run reached
reads it first (`readRecurringPaymentStep`, HOO-2185): the effect at `finalized` means it landed
and is not sent again; only at `confirmed` means it is landing; a saved send is looked up with
transaction history, and no record once the chain is past its block height means it can never
land, so its signature is cleared and the step is sent again. A step the chain cannot settle yet
(landing, before its expiry, or the read failed) answers 409 and leaves the attempt in flight,
never failed or reset, so recovery finishes it. Collection reads its saved pull the same way.

A replay of activate, cancel, resume or collect finds the attempt its key claimed and returns the
schedule as it stands now, which may still be mid-transition (the cron finishes it); clients poll
GET. The cron does not recover an `updating`
schedule, so an in-flight update attempt is never an answer: stored, it would hold the key on
`updating` for 24 hours. A same-key PATCH retry that finds its attempt in flight gets 409
`IDEMPOTENCY_KEY_IN_FLIGHT` with `Retry-After` (unstored) until the schedule goes stale, then runs
the handler, which resumes the attempt under the same key; a settled update attempt replays its
answer. Every keyed cancel, resume and PATCH that is answered leaves an attempt under its own key,
so its retry past 24 hours never runs again over a later change: a no-op (a cancel of a canceled
schedule, a resume of an active one, a PATCH that changes nothing) writes a confirmed attempt that
changes nothing. An activate needs no no-op attempt: a schedule never returns to
`pending_activation`, so a retry cannot activate again. A request never finishes another key's
in-flight attempt silently: activate, cancel, resume and collect refuse it as in flight (409,
unstored), the claim rolls back, and the cron finishes it; a
PATCH, which the cron does not recover, may finish it, and writes its own confirmed attempt in the
same transaction as the finalize, so the update never lands without the record its retry is
answered from.

Custody wallet creation (`POST /v1/wallets`) moves no money but creates a provider wallet before its
row, so it has no row to write first and stays `serverErrors: "store"`, except where the provider
dedupes on the request id: there its authorize step calls `markIdempotencyRerunnable`, before the
key is claimed, so a 5xx (the provider made the wallet and saving its row failed, its answer was
lost, or the replay lookup failed) releases the key and a same-key retry runs again and adopts that
wallet, where a stored 5xx would push the client to a new key and the provider to a second wallet
(HOO-2565). `WALLET_CREATE_DEDUPE` in `@sdp/types/custody` lists those providers by custody mode:
Managed Privy and Coinbase CDP, and Connection Privy, permanently; Connection Fireblocks only within
its 24-hour idempotency window. A keyed create derives a
request id from the key, scoped by organization, project and credential (the raw key never reaches
a provider), and records it with the fingerprint on the `custody_wallets` row (migration 0136). A
retry the key cannot answer (a takeover, or past 24 hours) is answered from that row by
`replayFromRecord` without calling the provider; another request on the same key is 422. That
replay returns the wallet as it is now (its current label and status), not as the first response
showed it. A crash
between the provider call and the row is covered only where the provider dedupes on the id:
Privy (`privy-idempotency-key` plus a derived `external_id`, looked up only when the create does
not answer with the wallet) and Coinbase CDP
(`X-Idempotency-Key` plus an account name seeded by the id). Fireblocks, Turnkey, Para, DFNS,
IBM Digital Asset Haven, Anchorage and Utila get no id from our clients, so that window can still
leave a second, unreferenced wallet there: a crash after the provider created the wallet and before
the row was written leaves an orphan provider wallet, and the retry creates another. The follow-up
is an intent row written before the provider call, which the retry finds and completes instead of
calling the provider again.

A lapsed lease alone does not mean the request died: a database blip longer than the lease (a
Cloud SQL failover during a slow custody sign) makes renewals fail while the request still runs.
So a claim whose lease lapsed without being released counts as live until `claimed_at` plus the
renewal cap plus the lease, and a retry before then gets 409 `IDEMPOTENCY_KEY_IN_FLIGHT` with a
`Retry-After` of the time left (at most 60 seconds). After that the claim is treated as dead (a
crash, a failed write of the outcome, a request past the renewal cap).

A route takes over a dead claim when it declares `serverErrors: "rerun"` or
`recovery: "record"`. A retry can run the handler again. When the route mounts
`replayFromRecord`, an existing domain row answers the retry. Both steps carry markers
(`declaredIdempotencyRecovery`, `declaresRecordReplay`), and the route inventory pins that every
route mounting `replayFromRecord` sets it. On any other route nothing
would stop the retry from running the handler twice, so it gets the terminal 409
`IDEMPOTENCY_KEY_OUTCOME_UNKNOWN` with no `Retry-After`: the caller reads the resource with GET to
see whether it ran, then sends again with a new key. That answer is not stored and the claim is
left as it is, so every retry with the key gets it until the key expires (or until a hung original
records its outcome after all, which is then replayed). A released claim (a refusal, a `rerun`
5xx, an error a composite caller cannot classify) is taken over at once on any route.

**Outcomes.**

| Case                                                                                                                                         | Stored?                                                                                                       | Answer                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No key on a `required` route                                                                                                                 | No, nothing claimed                                                                                           | 400 `IDEMPOTENCY_KEY_REQUIRED`                                                                                                                                  |
| Malformed key (not 1-255 printable ASCII)                                                                                                    | No, nothing claimed                                                                                           | 400 `BAD_REQUEST`                                                                                                                                               |
| Same key, different fingerprint                                                                                                              | No                                                                                                            | 422 `IDEMPOTENCY_KEY_REUSED`                                                                                                                                    |
| Original still holds its lease                                                                                                               | No                                                                                                            | 409 `IDEMPOTENCY_KEY_IN_FLIGHT` + `Retry-After`                                                                                                                 |
| Original's lease lapsed unreleased, within `claimed_at` + renewal cap + lease                                                                | No                                                                                                            | 409 `IDEMPOTENCY_KEY_IN_FLIGHT` + `Retry-After` (time left, at most 60s)                                                                                        |
| Lapsed unreleased past that window, `rerun` or `recovery: "record"`                                                                          | Taken over                                                                                                    | Answered from the domain row (or run again on `rerun`)                                                                                                          |
| Lapsed unreleased past that window, other `store` route                                                                                      | No; the claim is left as is                                                                                   | 409 `IDEMPOTENCY_KEY_OUTCOME_UNKNOWN`, no `Retry-After`; terminal, retry with a new key                                                                         |
| Domain row exists, different fingerprint (`replayFromRecord`)                                                                                | No                                                                                                            | 422 `IDEMPOTENCY_KEY_REUSED`; a transfer batch's run, 409 `TRANSFER_BATCH_RUN_EXISTS`                                                                           |
| Domain row exists, same fingerprint (`replayFromRecord`)                                                                                     | Yes                                                                                                           | The row's answer + `Idempotent-Replayed: true`                                                                                                                  |
| 400, 401, 403, 409, 429 (validation, admission, permissions, conflicts)                                                                      | No, unless the handler called `markIdempotencyCommitted`: a fresh claim is deleted, a taken-over one unlocked | Live; the same key runs again                                                                                                                                   |
| Non-5xx after the handler has written its domain row (`markIdempotencyCommitted`), such as a 400 `TRANSACTION_FAILED` after the transfer row | Yes, 24h                                                                                                      | Same status and body + `Idempotent-Replayed: true`; past 24h the failed row answers with the same status and code, and its message says to retry with a new key |
| 5xx, `serverErrors: "store"`                                                                                                                 | Yes, like Stripe                                                                                              | Replayed; retry with a new key                                                                                                                                  |
| 5xx after domain commitment, `committedServerErrors: "store"`                                                                                | Yes, 24h                                                                                                      | Exact response replayed; GET returns current operation state                                                                                                    |
| Other 5xx, `serverErrors: "rerun"` or `markIdempotencyRerunnable`                                                                            | No: unlocked, still bound to its fingerprint                                                                  | A same-key retry recovers from the domain row or runs again                                                                                                     |
| 2xx and other 4xx                                                                                                                            | Yes, 24h                                                                                                      | Same status and body + `Idempotent-Replayed: true`                                                                                                              |
- A success or committed refusal spends its key: the retry gets the same
  answer, never a different one from the row (a 400 first, then a 200
  `status: "failed"`). To try again after fixing the cause, send a new key.
  Server errors follow the declared policy above. Recurring-payment attempts differ: their
  handlers never call `markIdempotencyCommitted`, a failed attempt is left out of their unique
  index, and the schedule returns to its prior state. What a same-key retry gets depends on how the
  failure was answered:
  - a 400, 401, 403, 409 or 429 (`TRANSACTION_FAILED`, `SIGNING_FAILED`, a state conflict) is not
    stored, so the retry runs the action again;
  - a 5xx is unlocked (`serverErrors: "rerun"`), so the retry runs the action again;
  - any other 4xx, such as a 422 `SIGNING_REJECTED` or a 404, is stored like any answer and
    replayed for 24 hours with `Idempotent-Replayed: true`. Only after the key expires does the same
    key run the action again, because the failed attempt row no longer answers it. To try sooner,
    send a new key.
- An off-ramp deposit that fails before anything is signed puts its row back as it was
  (`markIdempotencyReleased`): the sale awaits its deposit again, the refusal is not stored, and a
  same-key retry, such as the dashboard's, sends the deposit again.
- `serverErrors` is required: each route states which applies. `rerun` is only for a route whose
  handler writes its own row under a unique key before it moves anything and answers a retry from
  that row; every other route stores the 5xx.
- Inside a route's chain, Hono's error handler maps every thrown error to a response before this
  step sees it, so a non-`AppError` reaches it as a 500 and is stored on a `store` route.
- An error thrown past a caller that composes `runIdempotency` (outside Hono's chain) is stored
  only if it is an `AppError`, whose status is known. Any other error is unlocked and stays bound
  to its request instead of storing a guess.
- A success is never unlocked. A body over 1 MiB is stored without its body, and a bodyless status
  (204, 205, 304) replays without one.

**Lease.** 60 seconds by default, set per route, and renewed every third of the lease while the
handler runs. A request still running after 15 minutes (`maxLeaseRenewalSeconds`) is treated as
hung: renewal stops and logs `sdp_idempotency_lease_renewal_cap`. Statement and signing timeouts
end requests well before that.

Crash recovery waits until `claimed_at` plus the renewal cap plus the lease,
about 16 minutes by default. Routes that rerun or recover from a record can
then take over the claim. Other routes return `IDEMPOTENCY_KEY_OUTCOME_UNKNOWN`. The
trade-off is deliberate: a retry of a request that really crashed waits up to that long, getting
409 `IDEMPOTENCY_KEY_IN_FLIGHT` meanwhile, so that a live request whose renewals fail is never run
twice or reported unknown while it still finishes. A refusal or a `rerun` 5xx releases its claim
and is not delayed.

**No bypass.** Every request on a route with the step goes through it. (Approved-operation
executions and Dry-Run skipped it until approvals and wallet policies were removed, HOO-1889.)

**Retention.** 24 hours. Expired rows are pruned hourly in-process and on every run of the managed
reconciliation job. A claim ignores an expired row. Unlocking marks a row released: a takeover can still claim it, and
it is not alerted on. A row still `in_progress` whose lease lapsed without a release when it is
pruned (`sdp_idempotency_unfinished_pruned`) or replaced by a new claim
(`sdp_idempotency_unfinished_replaced`) is a request that crashed before recording an outcome;
both log at error level for alerting.

**Declaration.** The step carries `Symbol.for("sdp.idempotency")` with its mode. `IdempotencyKeyMode`
lives in `@sdp/types`.
- A route mounts the step itself, directly after its `authorize` step. A future composite route
  declaration can call the exported `runIdempotency` in the same position.
- The OpenAPI inventory reads `Symbol.for("sdp.idempotency.serverErrors")`
  alongside the recovery marker to check the interrupted-request guidance.
- `recovery: "record"` is carried as `Symbol.for("sdp.idempotency.recovery")`, `replayFromRecord`
  as `Symbol.for("sdp.replayFromRecord")`, and each route validator as `Symbol.for("sdp.validate")`
  with its target, for the route inventory.
- `authorize` carries `Symbol.for("sdp.authorize")`. When the route-declarations primitive lands,
  the markers become `RouteDeclaration.authorize` and `RouteDeclaration.idempotency`.

## Consequences

- A replay is only ever served to the credential that made the original request.
- Response bodies are stored in plaintext for 24h under forced RLS. Routes that return secrets
  never use the step; `routes/idempotency-route-exclusions.test.ts` pins API key and provider
  credential routes.
- Before a route takes accept mode, check its response for regulated data, such as counterparty
  bank details.
- A replay from this step returns the stored response, a snapshot: a transfer stored as
  `processing` replays as `processing`. A replay from the domain row (after a takeover, or past 24
  hours) returns the row's current state. Clients read the outcome with GET and never re-POST to
  learn it.
- Modules outside `stable` keep their own key handling until promoted. Their row fingerprints then
  become the backstop.
- `PATCH /v1/payments/recurring-payments/{id}` requires the key with the other money routes:
  editing an active schedule signs and broadcasts a replacement subscription.

### Known risks

- A non-`AppError` thrown by a mounted route becomes a 500 in Hono's error handler before this step
  sees it, so a `store` route stores and replays that 500 even when the handler moved something
  first; the caller reads the resource with GET before retrying with a new key. Only a composite
  caller of `runIdempotency` that lets a non-`AppError` escape unlocks the claim, and a same-key
  retry then runs again unless the handler's own row stops it.
- A `store` request still running past the renewal cap plus the lease is answered
  `IDEMPOTENCY_KEY_OUTCOME_UNKNOWN`, but it can still finish and record its outcome. A caller that
  already retried with a new key may then have caused the operation twice.

## Follow-ups

- HOO-2045: split `requestGate` into `authorize`, `replayFromRecord` and admission on Earn,
  issuance and ramps.
- HOO-2046: stable routes validate path and query params at the route (the param sweep).
- HOO-2047: payment requests in the public OpenAPI document.
- Custody wallet create: an intent row before the provider call, for providers that do not dedupe
  on a request id (see "Two layers").

# Code standards

Rules every change to this repo follows. Reviewers (human, Greptile, and the `sdp-review` skill) flag violations; cite the section when you do.

## Correctness

- **No fallbacks.** Required data fails loudly. Don't paper over missing values with `?? x`, `|| x`, `|| {}`, `|| []`, optional chaining on data that is always present, default parameters, or a `try/catch` / `.catch(() => …)` that swallows the error and returns a default. A defaulted `{}` flowing into an all-optional schema or a spread is the worst case: it turns a dropped payload into a silent 200 no-op. Tests included: a swallowed setup error hides every failure behind it. No "shouldn't happen" guards. Mapping an optional field to an explicit `null` (`input.memo ?? null`) is fine. If a fallback on required data is genuinely needed, justify it in the PR.
- **Tighten types, not runtime guards.** A guard or ternary that defaults one arm of a union means the type is too loose. Fix the callers and delete the dead arm.
- **No inferred stages.** Anything that moves through stages (a transfer, a plan, a job, a provider session, an approval, a multi-step form) holds its stage in one explicit value: a status tuple in `@sdp/types` with its transition table (see "Status sets" under TypeScript), or a discriminated union for in-memory and UI state. The stage is never read off which nullable columns or timestamps are set (`signature` set and `submitted_at` null), a combination of booleans (`isSubmitting`, `isDone`), or the order of `if` checks. A timestamp records when a transition happened; it is never the state. Signs you are writing one: a second flag or nullable column that changes behaviour, a comment like "only reachable after X", or two call sites deriving the same condition. Name the states and their transitions first, then branch with an exhaustive `switch`.
- **Read single-valued inputs where the decision is made.** A deployment constant, a stage table, or the request's project is read at the point of decision, not threaded through every call. Tests swap it with `vi.mock` / `vi.spyOn`.
- **Gate at the choke point.** A rule lives inside the one function every path already passes through (factory, store write, middleware), and it refuses before any state check or 4xx a loader raises. Any read that reports the same rule (availability, eligibility) calls that gate's decision function, so the two can't disagree. "Call X at every entry point" is the smell.
- **Related DB writes share one transaction.** One logical state transition is one `db.transaction(cb)`: its invariant reads and every create, update, archive, audit, and outbox write. Pass the same transactional client through every callee (the executor adapter in `apps/sdp-api/src/db/client.ts` lets existing repositories run inside it) and never mix it with the root client. Failures escape so the transaction rolls back; catching a failed write and continuing is a violation. Provider and RPC calls can't roll back, so they sit behind an idempotent staged state or outbox. A failure-path test proves a mid-sequence failure rolls back every write. Every query stays scoped by the authenticated tenant or parent id.
- **No hand-rolled money math.** Decimal amounts go through `@sdp/payments/decimal` (`sumDecimalAmounts`, `compareDecimalAmounts`, …) and base-unit conversion through `@sdp/solana/amount`. Never a bare `reduce` over amount strings. Exact `bigint` lamport arithmetic is fine. Missing an operation? Add it to `@sdp/payments/decimal`.
- **Prefer native environment signals.** `NODE_ENV` (and framework equivalents) distinguish development mode from production mode, not local runs from deployed runs. Local containers can run in production mode. Use the signal that matches the decision, and check existing configuration before adding a new gating variable.
- **Reuse before you add.** Before writing a helper, search the shared modules, `@sdp/*` packages, installed dependencies, and the standard library; date/currency formatting, id generation, and retry/dedupe logic almost always exist already. New code goes where similar code lives.
- **Prefer `@solana/kit` and Mosaic** over hand-rolled transaction, account, token, codec, or RPC code: Kit's branded types, codecs, commitment comparison, transaction size checks, and typed RPC methods over hand-written commitment ordering, packet-size constants, raw JSON-RPC payloads, Solana-specific base64 conversion, signer-shaped casts, or `as Address` / `as Signature`. Compare against the Kit version pinned here; an API that exists only in a newer release is an upgrade candidate, not a new dependency. An `@sdp/*` wrapper earns its place only by adding SDP behavior (transports, retries, observability, tenant policy, provider normalization, persistence, idempotency).

## Timestamps

- **PostgreSQL.** Use `timestamptz` for new instants. Compare typed values and use
  a stable ID tie-breaker when paginating. Keep cursor precision equal to the
  stored column's precision. Use `DATE` for calendar dates.
- **Existing text columns.** Write canonical UTC text with `sdp_iso_now()` or a
  normalized timestamp. `sdp_datetime_now()` is a compatibility alias for old
  revisions. Use `sdp_parse_timestamp(column)` while a column contains mixed
  historical formats. It interprets legacy offset-free text as UTC. Retire the
  conversion after the column is migrated. Check query plans as the runtime
  role before adding a conversion to an indexed predicate. Use
  `sdp_format_timestamp` when SQL needs to emit UTC text with milliseconds.
  For reports and worker scans, `sdp_try_parse_timestamp` lets valid rows
  proceed when a stored value is unreadable. Check the original column for
  `NULL` when it means no deadline.
- **Compare instants, not text.** Parse a timestamp stored as text before you
  compare, sort or aggregate it. In SQL use
  `sdp_try_parse_timestamp(column) <= ?::timestamptz`, or
  `appendStoredTimestampRange` when an index should narrow the scan. In
  TypeScript use `parseStoredTimestamp`. Do not use text operators (`<`, `<=`,
  `>`, `>=`, `BETWEEN`, `max`, `min`, `GREATEST`, `ORDER BY`) on the stored
  text, a `::timestamptz` cast of it, `new Date(value)`, `Date.parse(value)`,
  or string comparison. Text order is wrong for mixed precision (`…:00Z` sorts
  after `…:00.000Z`) and for legacy offset-free values. A cast reads
  offset-free values in the session time zone. Equality on the stored bytes is
  fine where the value is a key. A worker scan and the locked recheck that
  guard the same transition use the same comparison and the same inclusive
  bound. State what an unreadable value does (usually it holds that row and
  lets the others proceed) and test it.
- **Expiry.** Access ends at the deadline. In JavaScript, use
  `isStoredDeadlineReached` for persisted admission deadlines, including text
  written by earlier releases. A null deadline has no cutoff. An unreadable
  deadline denies admission. Require a valid deadline when it controls lease
  reuse or data deletion.
- **API.** Emit RFC 3339 UTC such as `2026-01-02T03:04:05.000Z`. Use
  `timestampInputSchema` to require an explicit offset and normalize the value.
  Where an operation already fingerprints the caller's spelling, validate it
  with `offsetTimestampSchema` and normalize after fingerprinting. Use
  `normalizeStoredTimestamp` for known historical SDP values.
  See [`@sdp/types/timestamps`](../../packages/sdp-types/src/timestamps.ts).
- **Dashboard.** Format instants with the viewer's locale and IANA time zone
  using `apps/sdp-web/src/lib/date-format.ts`. The formatter reads known legacy
  SDP timestamps as UTC during the rollout. Keep date-only values in
  `YYYY-MM-DD`. Resolve a user's wall-clock input in their time zone before
  submitting an instant, and test daylight-saving transition behavior.
- **Caches and protocols.** Name Unix-millisecond fields `storedAtMs`,
  `expiresAtMs`, or `claimedAtMs`. Version browser storage and disposable Redis
  keys when their stored value changes shape. Keep shared coordination keys and
  their encodings stable across concurrent revisions.
  Use documented units for protocol time, such as seconds in Solana block time
  and JWT `exp`. Keep signed payloads and the exact stored audit-ledger strings
  used for hashing. Normalize the read projection used for display and
  time-based queries.

Migrate legacy columns in batches using the
[timestamp rollout stages](../decisions/0014-timestamp-storage.md).

Run the catalog check to catch new noncanonical timestamp columns and stale entries in
the [legacy inventory](../../apps/sdp-api/src/db/migrations/legacy-timestamp-columns.txt).
Cover conversions under UTC and a non-UTC zone, with cases for fractional
precision and daylight-saving transitions where relevant.

```bash
pnpm -C apps/sdp-api exec vitest run src/db/migrations/timestamp-column-coverage.test.ts
```

## Concurrency on money and external-spend paths

Every path that moves money or spends with a third party enumerates its interleavings before code is written: the same idempotency key concurrently, the same key with a different payload, no key, a crash between each durable step, a definitive rejection, an ambiguous timeout, a background reconciler racing the request, and a retry after failure. Solve them with idempotency fingerprints and database constraints, not locks or timing.
- **Claim before spend.** A unique-index `INSERT` decides the race before any fee-payer signature, provider call, or broadcast. The loser returns the winner's row having spent nothing.
- **Compare-and-set every transition:** `WHERE status = <the state it was computed from>`, or the source states the lifecycle's transition table allows for the target. Never `status = COALESCE(?, status)` or a status write with no status guard. Zero rows updated means the race was lost: answer `409 conflict()` or return the winner's row.
- **Release reservations deterministically** when a transaction is definitively not broadcast (`prepareOwnedSubmission` + `releaseDefinitelyUnbroadcast`). Never a bare `signAsFeePayer` on a path that can fail to send.
- **RPC acceptance is not confirmation.**
- **Every intermediate state has a terminal rule.** A state SDP is in the middle of acting on, or waiting on a provider or the chain for (activating, submitting, processing, awaiting payment, settling), names the cron that finishes or undoes it and how long a row may sit before that cron acts. A state that only an API call moves (draft, active, paused) needs neither. A row never waits on a mover that does not exist, and a new in-flight state ships with its mover.
- **Name the outcome of every provider and RPC call:** succeeded; refused (the provider definitively said no, and asking again won't change it); unavailable (nothing can have happened and a later try may work: a failed read, a rate limit, maintenance, or our own breaker); or unknown (a send or create that timed out or got a 5xx may have happened). Refused maps to a 4xx, or to the next route when the route allows one. Unavailable maps to `503` (`serviceUnavailable()` / `providerUnavailable()`), or to `502` (`solanaRpcError()`) for a failed RPC read, never a 500. Unknown is persisted and settled by a reconciler, never retried blind. Only a tagged provider refusal falls through to another route; a caller's own bad request never does. A malformed response is never a `null` or an empty result: after a send or create it is unknown, otherwise unavailable.
- **Claimed fields are immutable.** A value written as part of a claim (residence country, provider reference, currency, destination) is first-write-wins in SQL (`WHERE x IS NULL`, or a merge where stored keys win). A later request naming a different value gets a `409 conflict()` before any provider call. Never a silent overwrite, never "latest wins".

## RPC and fee payment

Every on-chain path reads its cluster from the open cluster scope (`currentClusterScope()`, `docs/decisions/0007-cluster-scope-ambient.md`); nothing passes a cluster, environment, RPC client or fee payer that the scope already holds. New code uses only these entry points:

| Need                                                | Use                                                                                                                                                                                                                                                                                                               | Never                                                                                                                                                                                                         |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Solana reads, builds and sends                      | `createClusterRpc()` (`@sdp/rpc/factory`), or `createClusterRpc({ timeoutMs })` for a client handed to a helper that sends without a signal                                                                                                                                                                       | `createRpc`, kit's `createSolanaRpc`, an RPC URL from env. `createRpc(url)` is only for endpoints outside the pool: a Private Channels gateway (`createPrivateChannelLocalRpc`) and a Rings tenant connection |
| Wallet signature history                            | `createClusterHistoryRpc()`, observed transfers only                                                                                                                                                                                                                                                              | Reordering the pool anywhere else                                                                                                                                                                             |
| Helius DAS                                          | `services/helius-das.service.ts`                                                                                                                                                                                                                                                                                  | A direct Helius call                                                                                                                                                                                          |
| Open a scope                                        | Project middleware, `/pay` context, cron runner (`cron/runner.ts`; tests may too)                                                                                                                                                                                                                                 | Opening a scope in a service                                                                                                                                                                                  |
| The Fee Payer's chain reads (fee price, settlement) | `priceSponsoredTransaction`, `getSponsoredTransaction`, `sponsoredFinalizedHeight`, `getSponsoredSignatureStatus` (`@sdp/fee-payment/chain-reads`)                                                                                                                                                                | `createKoraUpstreamRpc()` outside `@sdp/fee-payment`; the managed pool for budget reads                                                                                                                       |
| A sponsor that signs                                | `createSponsorshipFeePayment(env, scope, movement, { custodyWalletId })` (the custody wallet that signs the sponsored transaction; null only when none does, as on `/pay`), with `resolveRequestSponsorshipScope(c)` or `resolveProjectSponsorshipScope(env, owner)` (refuses a project from another environment) | `createKoraAdapter`, `KoraAdapter`, `KoraClient` (`pnpm check:value-movement` pins them)                                                                                                                      |
| Only the fee-payer address                          | `resolveSponsoredFeePayer(env, scope)`                                                                                                                                                                                                                                                                            | Building a sponsor to read its address                                                                                                                                                                        |
| Send a sponsored transaction                        | `submitSponsoredTransaction({ feePayment, rpc: createClusterRpc(), transaction, lastValidBlockHeight, store })`                                                                                                                                                                                                   | Kora's `signAndSendTransaction`; `signAsFeePayer` followed by your own send                                                                                                                                   |
- **The store makes the send recoverable.** `SignedSubmissionStore.persistSigned` saves the signature before the send; `clearSigned(signature)` runs only on a definite preflight refusal, which proves nothing was broadcast. Subscription steps get theirs from `createSubscriptionStepStore`.
- **Kora config is checked once at boot** (`assertKoraConfigured`): a cluster sets `KORA_<CLUSTER>_URL` and `KORA_<CLUSTER>_RPC_URL` together or not at all. Request code only asks `isKoraSponsorshipConfigured(env)`; a cluster without Kora answers 503, never a silent wallet-pays fallback.

**How SDP uses Kora.** Kora is the only Fee Payer: one service per cluster, each with its own KMS signer and policy, reached at `KORA_<CLUSTER>_URL` (a private Cloud Run service on SDP's deployments, called with a metadata-server identity token). SDP calls four Kora methods:
- `getPayerSigner`: the fee-payer address a message names. Cached per process per Kora URL for 5 minutes and pinned for one request; a refused sign drops it, so a signer rotation costs one refused request.
- `getConfig`: Kora's policy (`max_allowed_lamports`, `fee_payer_policy`), read on every admission so a policy change applies at once.
- `signTransaction`: adds the fee-payer signature to a custody-signed transaction, carrying a `user_id` quota identity built from the scope (`sdp:v1:<environment>:<org>:project:<project>:<actor>`). SDP checks the returned bytes sign the same message before it saves or sends them.
- Never `signAndSendTransaction`: SDP sends every sponsored transaction itself (local Kora configs disable it).

Kora simulates against its own Solana RPC (`KORA_<CLUSTER>_RPC_URL`); the budget prices and settles on that same RPC through the chain reads, so the ledger sees the chain Kora signs against.

**Sponsorship budget** (`apps/sdp-api/src/services/sponsorship-budget.service.ts`): every sponsored signature is admitted against lamport limits before Kora signs.
- **Policies** exist per network (devnet, mainnet) at three scopes (global, organization, project), each with per-transaction, hourly and daily lamport limits. All three must allow the spend.
- **The ceiling** is the message's network fee, priced on Kora's upstream, plus Kora's `max_allowed_lamports`, always: the policy read is not bound to the signature, so the reservation assumes the worst outflow Kora allows and reconciliation settles the actual lamports.
- **A reservation** (a Postgres ledger row plus Redis window counters) moves `reserved → signed → submitted → committed`. It is `released` when the send is provably refused or the transaction provably never landed (the `finalized` block height passed the reservation's last valid block height and its signature is absent from history), and `charged_unknown` when the outcome can't be proven: counted, never refunded.
- **The reconciler cron** settles actual lamports from the chain through the chain reads. A ledger or Redis failure trips the network's breaker, which refuses sponsorship until it recovers. A reservation pins Kora's signer and policy fingerprint; a mismatch fails closed.

## Platform obligations

A change that triggers one of these must handle it.
- **One action per route.** Every route declares exactly one action with `requireAction("module.verb")` (`apps/sdp-api/src/middleware/require-action.ts`), from the registry in `packages/sdp-types/src/actions.ts`, or is marked `publicRoute(reason)`; `route-actions.test.ts` pins every route and fails a new one until it declares. Verbs: `read` views; `manage` creates or edits SDP rows reversibly; `execute` is irreversible or leaves SDP (on-chain, provider calls, money movement, and anything that changes where money goes); `configure` is provider or credential setup. Never check a caller's permission strings in a handler: a response mixing two sensitivities calls `callerMayPerform(c, action)`. Splitting an action adds its old name to `ACTION_ALIASES` with every piece; a new action reaches no existing key. Exits that return funds (cancel, reclaim) take `manage`, so a key that can no longer execute can still unwind.
- **Idempotency coverage.** A POST/PATCH/PUT/DELETE route in a `stable` module (or any route that moves money) runs validation, then `authorize(fn)` from `apps/sdp-api/src/middleware/authorize.ts` (or `authorizeNone(reason)`), then `idempotent({ key, serverErrors })` from `apps/sdp-api/src/middleware/idempotency.ts`, then replay from the domain row and admission, then the handler. Money-moving routes use `key: "required"`; `serverErrors: "rerun"` only where the handler writes its own unique-key row first and answers a retry from it. Violations: an access check left in a handler or after `idempotent()`; a state check (resource active, request pending) inside `authorize`; a handler that is not re-entrant after a takeover (signs or sends twice, or 409s on a request that already succeeded); an external call with no intent row first on a `rerun` route; a route that mounts `replayFromRecord` without `recovery: "record"` on its `idempotent()` step; a new direct read of the `Idempotency-Key` header or a new per-module replay table; the step on a route whose response carries a secret; or a dashboard/BFF mutation that does not send or forward the key. See `docs/decisions/0009-idempotency-keys.md`.
- **Money admission.** Anything that starts new money movement is admitted against the organization's live state (`apps/sdp-api/src/lib/money-admission.ts`, `docs/decisions/0007-money-admission.md`). A flow that signs names its own module's movement from `MOVEMENTS` (`packages/sdp-types/src/movements.ts`) when it resolves the custody signer or fee sponsor, which decide at signing time; borrowing another flow's id, an exit above all, bypasses admission. A start that signs nothing (a provider quote, session, or payout) or runs without an authenticated actor (a job, `/pay`) calls `assertMoneyStartAdmitted` before its first provider call or new signature. Signers come only from the custody signer and fee sponsor; `pnpm check:value-movement` pins the constructors. Exits and confirm-only work never ask. Adding an exit, or turning a start into one, needs a named security reviewer.
- **Encryption at rest.** Credentials, key material, and sensitive provider data round-trip through the KMS-backed crypto (`apps/sdp-api/src/lib/gcp/kms-client.ts`; `lib/spc-credential-crypto.ts` is the pattern), never a plaintext column. SSN, CDD, and bank details are never persisted: pass them through to the provider just in time.
- **Kora budgets.** Anything new that Kora sponsors (fees, ATA rent, a new sponsored instruction) is admitted and debited through `apps/sdp-api/src/services/sponsorship-budget.service.ts`, reached only through the entry points in "RPC and fee payment".
- **Served paths.** A change to `apps/sdp-api/src/routes/served-paths.generated.json` is deployed in order with sdp-infra, which syncs the list through its `sync-served-paths` workflow. An added route family: sdp-infra syncs and releases the list to every environment before the pull request merges. A removed family: the pull request merges and is released everywhere first, and sdp-infra syncs after. A rename is both, in two pull requests: the first adds the new family and keeps serving the old one, the second removes the old one. The pull request body names the sdp-infra change. Violations: a diff to the generated file with no sdp-infra change named, or one pull request that both adds and removes a family.
- **Metered quota.** A route that costs real money or provider calls (signing, provider-backed, RPC-heavy) mounts behind `meteredQuota` (`apps/sdp-api/src/middleware/metered-quota.ts`) like the existing paid routes.
- **Release-channel gating.** A nav item, tab, filter, chip, or option list naming SDP modules or ramp providers comes from the channel-capped flags (`enabledTransactionModules(flags)`, `getEnabledRampProviders()`, `isModuleInDeploymentReleaseChannel`), never a raw tuple from `@sdp/types` or a copied list. A new API route sits behind `requireModule`. CI runs `experimental`, so a gating test renders with stable-capped flags. See `docs/decisions/0005-release-channels.md`.

## TypeScript

- No `any`. `unknown` only at genuine trust boundaries, parsed immediately: never an `unknown` parameter (except `cause`) or return type. No casts to get past the checker; any assertion other than `as const` carries a `SAFETY:` comment, and never chain assertions or widen a const to assert it narrower.
- **External input is parsed with zod at the boundary:** route bodies, params, and queries, webhook payloads, provider responses, and env at startup. Hand-rolled `typeof` / `in` narrowing, `Reflect.get`, `JSON.parse` casts, and `as`-typed payloads are violations.
- Finite sets use `as const satisfies Record<string, ValueType>`, never `enum` or `Record<string, string>`. Genuinely open JSON is `Record<string, unknown>`; an interface with an index signature only when known fields coexist with an open extension.
- Variant data uses `z.discriminatedUnion` (not `z.union`), and the type is derived with `z.infer`, never written by hand alongside it.
- **Status sets and their meanings live once, in `@sdp/types`.** A tuple `X_STATUSES as const` with its derived type, and every subset or predicate (terminal, in-flight, editable, transition tables) exported beside it, as in `RAMP_TRANSFER_STATUS_TERMINAL` / `isTerminalRampTransferStatus`. Never a local `const TERMINAL = [...]`, `new Set([...])`, `=== "a" || === "b"`, `.includes("x")`, or SQL `IN ('a', 'b')` in a service, repository, component, or test, even when typed against the canonical union. Migrations and single-status assignments are the only exceptions.
- Never a plain `string` where an `@sdp/types` constant set exists. Scripts import canonical types from `@sdp/types`. ISO codes are uppercase.
- Three or more branches use a `switch` with an exhaustive `never` default, not nested ternaries.
- No conditional empty-object spreads (`...(cond ? { x } : {})`), no parameters typed as bare `object`, and no "shape" in symbol names.
- **Imports name the defining file** (`docs/decisions/0010-module-boundaries.md`). No barrels or re-exports (`export … from`, or importing a symbol only to export it again); a package's public surface is its `package.json` `exports` list. No default exports outside framework-read files. No `../` imports: `@/` in an app, `#/` inside a package, `@sdp/<pkg>/<subpath>` across workspaces; same-folder `./` is fine.
- Token mints and labels come only from `@sdp/types/well-known-tokens` (`WELL_KNOWN_TOKENS`, `WELL_KNOWN_TOKEN_BY_MINT`, `SOL_MINT`, `wellKnownMint`, `CLUSTER_BY_SDP_ENVIRONMENT`). Never hardcode a mint address or a symbol mapping elsewhere.

## Tests

- Module mocking (`vi.mock`) is for single-valued ambient inputs only: deployment constants, release-stage tables, the request's project. Everything else is injected through real interfaces or swapped with `vi.spyOn` on the shared instance.

## Dependencies

- Registry dependencies use exact versions, no ranges or moving tags (`pnpm check:pinned-dependencies`); `workspace:*` and `catalog:` are fine. A new dependency needs a reason a few lines of code can't cover.
- A `package.json` change removes the dependencies it made unused.
- External `uses:` references in `.github/workflows/**` pin a full 40-character commit SHA with the release tag in a trailing comment. Local `./` actions are exempt.

## API (`apps/sdp-api`)

- Endpoint documentation describes signing responsibilities: the caller signs, or SDP requests signing through a connected provider. Never describe SDP as the wallet custodian or label a flow "SDP-custody." Explain SDP's non-custody model in overview, introduction, or FAQ content, not individual endpoint descriptions. Keep existing API field names and enum values accurate.
- A new resource is its own module: repository, `schemas.ts`, and handlers/route under `routes/<resource>/`. Child resources too: mount under the parent (`counterparties.route("/:counterpartyId/accounts", accountsApp)`), but never add the child's methods or schemas to the parent's files.
- Provider-specific code (request builders, mappers, id generators) lives in provider files; handlers keep orchestration and database access only.
- **Soft delete only:** `status = 'archived'` with partial indexes on active rows. No hard-delete paths or indexes built for cascade deletes. New tables get a `status` column with a `CHECK`; keep `ON DELETE CASCADE` foreign keys as correctness insurance, just don't index for them.
- Child-table repository methods are scoped by parent id: get, update, and archive as well as list. Cover it with a cross-parent test (wrong parent id returns null and leaves the row untouched).

### Ramp providers

- Follow [`ramp-provider-safety.md`](ramp-provider-safety.md) for immutable
  quotes, durable webhook replay, chain-verified completion, recovery, and
  required sandbox evidence. Provider `settled` is not transfer `completed`.
- One directory per provider at `packages/sdp-payments/src/ramps/providers/<id>/`: `client.ts` (HTTP only: auth, signing, parsing; no database or `AppContext`), a status mapping (`*-status-mapping.ts`: the provider's transaction object to `RampSettlementEvent`), optional `counterparty.ts` (present only when requirements are non-trivial), optional `provider-data.ts` (JSON codecs).
- One mapping per provider: the webhook parser and `fetchTransferStatus` both
  call the package's status mapping, so a pulled observation and a delivered
  one cannot diverge. The package contains no webhook handlers: envelope
  parsing, signature verification, and processors live in
  `apps/sdp-api/src/services/ramps/webhooks/<id>.ts`, with ingress in
  `routes/webhooks/handlers.ts`. Parsers `safeParse` with zod; unknown event
  types map to `ignore`.
- Every live provider implements `fetchTransferStatus` (one request per
  lookup) and has a status-pull entry and an abandonment horizon in
  `apps/sdp-api/src/services/jobs/sweep-ramp-transfer-statuses.ts`;
  typecheck fails until it does.
- Provider instances come only from `RAMP_PROVIDER_CLIENTS`, typed as the contract; a caller narrows to a direction with `rampClientFor`. A second instance breaks the webhook tests' `vi.spyOn` mocks.
- Adapters get `RampRuntimeContext` (`{ mode, cluster, credentials }`) and never the process env. The API resolves the keys once (`apps/sdp-api/src/services/ramps/runtime.ts`) for every call, availability check and discovery run. Outside the package, only a provider's webhook processor imports its modules, and only its status mapping (`packages/sdp-payments/src/ramps/boundaries.test.ts`).
- Provider clients never access the database. Route handlers and background jobs access it through repositories.

## Dashboard (`apps/sdp-web`)

- Reusable UI behavior is a hook holding the logic plus a component (like `ArrowPagination`), never inline state or slicing in the page or table.
- Multi-field forms use `useZodForm` with per-step zod schemas. Raw `useState` only for non-form UI state. Dynamic field sets that need per-render validity use a controlled map (`useZodForm.validate()` is imperative and mutates error state).
- No `useEffect` for derived or reset state: derive during render, and reset with a component `key` or the store-previous-value-during-render pattern.
- Every control that changes the flow (mode pickers, Back, step navigation) is disabled while any request is in flight, including a child form's: the parent derives one in-flight value from every form's `onPendingChange`.
- SWR keys, for `useSWR`, `useSWRMutation`, and global `mutate(...)`, come from the feature's colocated query-key factory (`payments/payments-query-key.ts`, `custody/custody-query-key.ts`, …), never an inline string or array. Conditional gating (`cond ? key : null`) stays at the call site.
- SWR: turn the `revalidate*` options off when the data can't change during the session.
- Tailwind: scale tokens only (`text-2xl`, `tracking-tight`), no arbitrary values (`text-[28px]`); convert one-offs when you touch them. Layout dimensions with no token may stay arbitrary, in rem (`h-[40rem]`) rather than px.
- Design-system input and select states use the CSS variables from `@solana/design-system`: `bg-[var(--input-bg-idle)]` / `-hover`, `border-[var(--input-border-idle)]` / `-focus`, and focus ring `shadow-[0_0_0_2px_var(--input-focus-ring)]`.

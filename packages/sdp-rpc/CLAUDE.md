# @sdp/rpc

Solana RPC clients, the balance-read context, and the transport helpers every
provider read path is built from.

## Transaction history versions

Every `getTransaction` read across SDP passes
`MAX_SUPPORTED_TRANSACTION_VERSION` from `@sdp/rpc/transaction-version`.
It is 1 so external v1 transactions can settle and reconcile; it does not
change the v0 transactions SDP builds or broadcasts. `pnpm
check:transaction-reads` runs in CI and requires the shared option on production
transaction reads. It rejects an omitted option or an explicit v0-only cap.

## Signature history bounds

`before` and `until` on `getSignaturesForAddress` must name a signature the
chain holds. Nodes answer `-32020` for any other (seen on Agave 4.5.2, mainnet
and devnet), and the pool returns that error without trying another provider. A
signature SDP signed but never saw land is no bound: read the page without it
and cut the page there, as `historySinceCreation` does for Earn's delayed
withdrawals.

## Parsed transaction receipts

`getTransaction` returns `FetchedTransaction`: token-balance arrays always exist,
while `tokenBalancesKnown` records whether the RPC supplied both raw arrays.
An empty normalized array alone cannot prove that no transfer occurred. Check
execution metadata, token metadata availability and ownership before treating
an absent credit as contradictory finalized evidence.

Use `getTransactionWithReceipt` when a provider parser also needs the original
instruction groups. It returns the raw `jsonParsed` response and the same
`FetchedTransaction` from one read.

## Pool slots

Each cluster's pool is every filled `SOLANA_RPC_<PROVIDER>_<CLUSTER>_API_KEY_URL`
slot, in `MANAGED_RPC_ENV_KEYS` order. Read a slot only through
`managedRpcSlotUrl`: an empty slot, or one holding `placeholder` (the value
sdp-infra seeds every app secret with), is unset. So a deployment can mount
every slot, and a provider joins the pool when its URL is filled in Doppler. A
filled slot on the wrong host still fails the pool (`not_configured`).

Managed deployments that serve Earn, including private preview, must configure
two distinct provider slots with different hostnames per admitted cluster.
Startup checks configuration before listening. Settlement still requires two
matching responses at runtime.

## Outbound pool

`apps/sdp-api/src/runtime/outbound-dispatcher.ts` installs one undici `Agent`
as the global dispatcher at API and job boot, so every `fetch` (kit, web3.js,
REST) shares it:
- `keepAliveTimeout` 19 s: past the ~16 s Treasury refresh and under a Solana
  RPC node's 20 s idle close, so steady refreshes reuse sockets (each closed
  socket holds a Cloud NAT port for 120 s).
- `keepAliveMaxTimeout` 60 s caps a server's Keep-Alive hint.
- No per-origin `connections` cap. A cap queues sends and builds behind a read
  burst to the same RPC, so never add one to the global pool.
- Installed only when the runtime's bundled undici major is 7, the major of the
  pinned npm `undici`. Any other major keeps Node's default pool and logs once.
  A Node bump that changes the bundled major also moves the npm pin and
  `PAIRED_UNDICI_MAJOR`.

## Dead-socket re-send

`withReadSocketRetry` (kit transports) and `fetchWithReadSocketRetry` (fetch
seams) re-send one JSON-RPC request once, at once, to the same URL, and only
when `fetch` rejected because the socket closed or reset before any response
(`UND_ERR_SOCKET`, `ECONNRESET`, "other side closed"). That is a pooled
keep-alive socket the server closed as it was reused.
- Re-sent: the plain reads in `READ_METHODS` (accounts, balances, blocks,
  slots, signatures, token reads).
- Never re-sent: `sendTransaction`, `simulateTransaction`, `requestAirdrop`,
  the blockhash and fee reads a transaction is built on (`getLatestBlockhash`,
  `isBlockhashValid`, `getRecentBlockhash`, `getFeeForMessage`,
  `getRecentPrioritizationFees`), unknown or provider-specific methods,
  batches, aborted requests, and a body that died after the headers
  ("terminated"). `socket-retry.test.ts` pins each.
- The managed pool and `createRpc` wrap every transport they build, and `contextAwareRpcFetch` is
  `withRpcReadContextFetch(fetchWithReadSocketRetry)`. Both helpers are
  exported from `@sdp/rpc/read-context` and `@sdp/rpc/solana`.

## Read transport order

A provider read transport must compose, innermost first:

raw transport -> attempt telemetry (`withAttemptTelemetry` in the managed
pool, pinned telemetry in an Earn scope) -> `withReadSocketRetry`
-> in-flight dedup -> `withRpcReadContext` -> deadline

Put the re-send below the dedup, so one re-send serves every joiner, and below
the read context, so a minimum-slot scope sees only the attempt that answered,
carrying the scoped payload. Sends, simulations and blockhash reads never take
a shared or re-sent path.

## RPC telemetry

The API supplies `setRpcTelemetrySink` from `@sdp/rpc/telemetry`. Sink failures
cannot change an RPC result. Events name the configured provider, cluster and
method; they never include endpoint URLs or request payloads. The package
passes every event through unsampled; sampling and caller attribution are the
API sink's job (`apps/sdp-api/src/runtime/rpc-telemetry.ts`).
- `managed_pool` counts each request sent: `withAttemptTelemetry` sits directly
  around kit's transport in every pooled endpoint, so a genesis probe is its own
  `getGenesisHash` attempt and a dead-socket re-send is its own attempt marked
  `socket_retry: true`. A request refused from the key-refusal memo sends
  nothing and logs nothing. The pool loop logs only `sdp_rpc_cooldown` and
  `sdp_rpc_failover`.
- `earn_pinned` counts physical transport calls inside
  `runWithPinnedRpcTelemetry`. Provider Kit transports pass their endpoint as
  the second argument to `withReadSocketRetry`; the fetch helper already
  instruments its calls. Outside the pinned scope those hooks do nothing.
- Successes are sampled per caller and carry `sample_weight`; queries sum the
  weights.
- HTTP 200 can carry a JSON-RPC error. Fetch classification reads a clone
  bounded to 64 KiB and one second without blocking the SDK. An unreadable
  result is `http_success_unverified`, never a confirmed success. Exclude
  those and `getGenesisHash` attempts from successful latency percentiles.
- Kit and fetch responses use the same Zod envelope parser and outcome
  classifier. Results stay opaque; the caller receives the original response.
- Caller cancellations and caller deadlines use `outcome: aborted`, retained
  without sampling. Provider failure rates count `failed` against
  `succeeded|failed`; they exclude cancellations and unverified responses.
  Managed endpoint timeouts remain failures and retain their existing failover.
- Mark each transport-owned deadline with `markRpcAttemptDeadline` before
  composing or forwarding its signal. Pinned provider timeouts then remain
  `failed`, including deadlines forwarded through shared reads; caller-owned
  cancellation and whole-request budgets remain `aborted`.

Telemetry adds no RPC calls and preserves provider request budgets.

## Read floors

`readStamp()` is one process-local, strictly increasing clock.
`withReadFloor(floor, fn)` scopes a read, and `readFloor()` reads that scope.
An in-flight share of provider requests must stamp each request it sends and
let a caller join only a request stamped after the caller's floor, replacing
an older entry for later callers. Hydration runs each read under the stamp
taken right after its position rows were read, and reconciliation close-out
under a fresh stamp, so neither reuses a request sent before that point. A
floor does not make an RPC node current; the minimum-slot scope does.

`withMinimumRpcSlot` requests confirmed state by default. Pass `finalized`
for a decision that must survive a rollback. A finalized slot floor alone
still permits a later confirmed bank. In-flight reads must match both the
commitment and the slot.

## Bounded clients

`createClusterRpc({ timeoutMs })` bounds each request end to end, failover hops
and genesis probes included, for a client handed to a helper that sends without
a signal. It takes behaviour only, never a cluster or URL: the client wraps the
scope's memoized pool transport, so failover, cooldowns and genesis proofs stay
shared, and it is memoized per deadline, receipt mode and pool. A caller that sends itself
passes `abortSignal` to `.send()` instead.

Earn settlement uses `createClusterRpc({ corroborateFinalizedReceipts: true })`.
Finalized transaction and block reads require two matching results from
distinct provider slots and hosts. Receipts compare identity, execution result,
balances, logs and instruction evidence in their requested encoding, with
display fields and compute metrics excluded (`receiptEvidence` in
`settlement-evidence.ts`). json and base64 receipts also compare loaded
lookup-table addresses, and base64 compares the whole wire transaction. A new
encoding on a corroborated read needs its own projection there: unprojected,
every field must match, and a newer RPC version's extra field stalls
settlement. Confirmed address history compares ordered
signatures, slots and errors when identifying a redemption cycle. The first
two reads run in parallel. While agreement is pending, one more provider
starts every 150 ms. Agreement cancels outstanding reads and timers.

## Earn's URL helpers (transitional, HOO-1881)

Earn reads the scope like every module, but its provider packages still build
their own transports from a URL and pin one endpoint per operation, until they
take clients (HOO-1881) and `withConsistentRpcReads` (HOO-2025). `factory.ts`
therefore exports two Earn-only functions, fenced by Biome to
`apps/sdp-api/src/services/earn/cluster-rpc.ts`:
- `earnClusterEndpointUrls(cluster)`: the scope's pool URLs in failover order,
  or none.
- `proveEarnClusterEndpoint(cluster, url)`: the pool's own genesis probe and
  proof cache for one of its URLs, so an endpoint the pool proved costs Earn no
  second probe, and the other way round.

Both take the cluster the provider asked for and refuse one that is not the
scope's (`CLUSTER_SCOPE_CONFLICT`), outside a scope (`CLUSTER_SCOPE_MISSING`),
or not in the pool. Delete them once the provider packages take clients.

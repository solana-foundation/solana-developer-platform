# Northstar Bank

Northstar is a self-contained Next.js App Router example of a bank that offers
**Checking** and **Savings**, where Savings is one SDP Earn strategy.
The React UI and its server routes deploy together, while SDP builds the
transactions and tracks each operation through signing, submission and settlement.

Run the demo with a sandbox project on devnet.
Checking is the demo wallet's token balance read from the configured Solana
cluster. Savings is the customer's position in the featured strategy, valued
by SDP. Moving money between the two builds, signs, and submits real
transactions on that cluster.

Only **Overview** is implemented. The other sidebar items are static navigation
affordances for the example.

## Screenshots

| Overview                                                     | Move to savings                                                | SDP project portfolio                                                           |
| ------------------------------------------------------------ | -------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| ![Northstar overview](./screenshots/northstar-dashboard.jpg) | ![Move to savings dialog](./screenshots/northstar-deposit.jpg) | ![SDP Embedded Yield dashboard](./screenshots/sdp-embedded-yield-dashboard.jpg) |

## How the bank maps to SDP

| Northstar               | SDP                                                                                                                                       |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Savings strategy        | `/v1/earn/discovery`, using `DEMO_STRATEGY_ID` or the first active DeFi strategy that accepts direct USDC deposits                        |
| Savings holding         | `/v1/earn/positions?sourceType=address&ownerAddress=...&discover=true`, including verified pre-existing holdings in integrated strategies |
| Move to savings         | `/v1/earn/deposit` prepares an operation for review                                                                                       |
| Move to checking        | `/v1/earn/withdraw` prepares an operation using the position ID and token amount                                                          |
| Submission and progress | `/v1/operations/{id}/submit`, then `/v1/operations?operationIds=...` reads of work in flight until verified completion                    |
| Cancellation            | `/v1/operations/{id}/cancel` discards a preparation the customer backs out of, when `canCancel` is true                                   |
| Withdrawal route        | `/v1/operations/{id}/refresh` prepares the chosen route when SDP returns `select_option`                                                  |

One dialog takes the amount, shows SDP's live terms, then follows the transfer
to completion. Closing it never stops a transfer; **Activity** keeps showing it,
and selecting a row reopens it. Preparing shows current estimates, minimum
proceeds and fees. A withdrawal comes back already prepared on SDP's route, the
instant one when it's open; a delayed route says it pays out later, and a queued
one adds its `discountBps` and `fillWindowSeconds`. Preparing does not sign or
broadcast. **Confirm** signs the exact transaction returned by SDP. The demo's
server sends its base64-encoded `signedTransaction` with the reviewed action ID
and version to `/v1/operations/{id}/submit`. Submit returns `202` when work is
durably accepted. SDP broadcasts and tracks settlement asynchronously. A queue
request escrows shares; completion requires a verified payout or return of
shares. Returned shares show as recovery, with no payout to checking.

Checking is the wallet's observed token balance. Savings uses SDP's observed
position value, with unavailable values left unknown. Discovery cannot establish
an acquisition date or cost basis for pre-existing holdings, so their earnings
remain unknown. APY is a decimal fraction with provider provenance and an
observation timestamp, which can also be unknown.

The four Earn endpoints serve this bank and the Treasury dashboard. The demo
uses `source: { ownerAddress }`, without creating or registering an SDP wallet.
Any compatible Solana wallet can sign the returned transaction. An SDP custody
wallet can pass `source: { walletId }` instead, and its custody provider signs;
both use the same `/submit` endpoint and operation lifecycle.

Cancellation and refresh are unavailable once `/submit` is accepted, including
while waiting for a signature. Cancellation never revokes an onchain transaction
or a provider withdrawal request. Backing out of a review cancels its
preparation when SDP's `canCancel` allows it. Otherwise the preparation stays
unsigned, out of **Activity**, and never counts toward earnings. The UI follows
SDP's advertised next action. A definitively failed operation stays terminal; a
new intent needs a new deposit or withdrawal request.

The HTTP client is in [`server/sdp-client.ts`](server/sdp-client.ts), server-side
signing in [`server/embedded-yield.ts`](server/embedded-yield.ts), and operation
recovery in [`src/lib/core-api.ts`](src/lib/core-api.ts).

## Architecture and security

- The API key and wallet keys stay in `server-only` modules. The page and API
  routes require the configured HTTP Basic credentials. Known link unfurlers
  can read the public page shell, which contains no account data.
- Mutations accept same-origin JSON. Before signing, the server checks the
  operation's wallet owner, the configured cluster and the expected fee payer.
  It signs SDP's exact stored message, including the optional partner fee payer.
- Preparation keys are saved before sending. The browser saves the reviewed
  operation action and idempotency key before asking the server to sign. Web
  Locks serialize execution across tabs. Storage refusal blocks a new action.
- Uncertain submissions retain the same action ID, version and idempotency key.
  Immediate retries send identical signed bytes; reload reads the same stored
  operation before signing. An advanced action returns its current state.
  A validated acknowledgement for that operation releases the local journal.
- Browser storage is only the example's recovery journal. A production app
  needs authenticated durable recovery across devices.
- Work in flight is read with one `operationIds` request every two seconds,
  backing off to 10 and then 30 seconds once it stops moving, and again on
  return to the tab. An API that refuses that read (a 4xx) gets dashboard
  reads instead; other failures retry on the next tick.
- A finished transfer appears only with a dashboard read made after it, which
  carries its balances; until one succeeds it stays in flight. The
  single-flight background dashboard read runs every 30 seconds and pauses
  while anything is in flight, since the chain confirms before SDP finishes.
  HTTP 429 pauses polling for the server's retry interval.
- A failed Confirm keeps its saved submission, so the dialog then offers only
  **Confirm again** or closing; it never discards it or prepares new terms.
  While recovery resends it, Activity keeps showing and watching it.
  The server caches discovery for five minutes; live balances are never inferred
  from requested transfer amounts.
- A normal refresh reads operations and positions, plus the checking token
  balance over RPC. Position discovery covers
  integrated strategies only; unavailable observations never count as empty.
- Pending withdrawal quotes never count as delivered assets. Earnings and
  portfolio totals remain unknown while escrow cannot be valued. Completed
  activity displays only verified settled amounts.
- API responses and SDP requests use `no-store`. No secret uses a
  `NEXT_PUBLIC_` variable or appears in browser props or API responses.

## Run locally

Prerequisites are Node.js 24+, pnpm 10.16+, Docker, and the team Doppler
development configuration described in
[`docs/ops/doppler-secrets.md`](../../docs/ops/doppler-secrets.md).

1. Install the repository and standalone example dependencies from the
   repository root:

   ```bash
   pnpm install --frozen-lockfile
   pnpm -C examples/embedded-yield-bank install --frozen-lockfile
   ```

   The example has its own lockfile so it stays copyable and does not add
   demo-only packages to the production workspace.

2. Start the local SDP stack:

   ```bash
   pnpm dev
   ```

   The stack defaults to local Postgres, Redis and the `experimental` release
   channel. Use the dashboard and API URLs printed at startup. The usual API
   URL is `http://127.0.0.1:8787`. Wait for the worker to populate discovery on
   a fresh database.

3. Select a sandbox project in the SDP dashboard and create an API key with
   **Earn Execute**, which includes Read. Add **Earn Manage** to test
   cancellation. The demo uses its own wallet.

4. Fund a dedicated devnet wallet with SOL and USDC using the
   [Solana faucet](https://faucet.solana.com/) and
   [Circle faucet](https://faucet.circle.com/).

5. Set the server environment using [the example configuration](./.env.example).
   Inject `SDP_API_KEY`, `DEMO_WALLET_PRIVATE_KEY` and `DEMO_ACCESS_PASSWORD`
   from your secret store. Set `SDP_API_BASE_URL` to the URL from step 2.
   Start Northstar from the repository root in that environment:

   ```bash
   pnpm dev:example:embedded-yield
   ```

Open `http://127.0.0.1:4173` and enter the configured Basic auth credentials.
Choose **Move to savings**, enter an amount and select **Review**. Check the
terms, select **Confirm** and watch the transfer reach **Completed** in the
same dialog.
Then use **Move to checking** to test a withdrawal. If SDP offers a route
choice, select one before confirming.

## Deploy to Vercel

1. Import this repository into Vercel.
2. Set the project root directory to `examples/embedded-yield-bank`. Vercel
   detects Next.js automatically.
3. Set the required variables from `.env.example` in the intended environment.
   Use a long random `DEMO_ACCESS_PASSWORD`.
4. Set `SDP_API_BASE_URL` to an SDP endpoint reachable from Vercel. A loopback
   URL such as `127.0.0.1` only works locally.
5. Deploy and authenticate with the configured Basic auth credentials.

Keep the API key, wallet key, and optional fee-payer key limited to the Vercel
server environment. Do not expose them as `NEXT_PUBLIC_*` values or paste them
into client-side settings. Shared links unfurl with the production hostname
that Vercel exposes as `VERCEL_PROJECT_PRODUCTION_URL`.

### Updating the hosted demo

The team's hosted demo is the `earn-embedded-demo` project in the
`solana-foundation` Vercel team. **It is not on CI/CD.** Git is disconnected,
so pushes and merges never build or deploy it and post no PR check. Deploy
updates by hand with the Vercel CLI. You need access to that Vercel project;
its environment variables already live there.

From a clean checkout of the commit you want live, at the repository root (the
project's root directory setting already points at this example):

```bash
pnpm dlx vercel@60.1.3 login
pnpm dlx vercel@60.1.3 link --scope solana-foundation --project earn-embedded-demo --yes
pnpm dlx vercel@60.1.3 deploy
pnpm dlx vercel@60.1.3 deploy --prod
```

`link` runs once per checkout and writes the gitignored `.vercel/`. Plain
`deploy` gives a preview URL to check first. `deploy --prod` is a separate
production build from the same tree, not a promotion of that preview, and uses
the Production environment variables. The CLI uploads your working tree, so
uncommitted changes ship too. Run the [validation](#validation) commands before deploying.

## Configuration

| Variable                     | Required | Purpose                                                                                                                                                                          |
| ---------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SDP_API_BASE_URL`           | No       | SDP API origin. Defaults to local port `8787`; Vercel needs a reachable origin.                                                                                                  |
| `SDP_API_KEY`                | Yes      | Sandbox key with Earn Execute. Add Earn Manage for cancellation.                                                                                                                 |
| `DEMO_ACCESS_USERNAME`       | No       | HTTP Basic username. Defaults to `northstar`.                                                                                                                                    |
| `DEMO_ACCESS_PASSWORD`       | Yes      | HTTP Basic password protecting the page and all API routes.                                                                                                                      |
| `DEMO_WALLET_PRIVATE_KEY`    | Yes      | Base58 or JSON-array Solana keypair used only by the server. Its token balance is checking.                                                                                      |
| `DEMO_FEE_PAYER_PRIVATE_KEY` | No       | Different funded keypair on `SOLANA_CLUSTER` that co-signs and pays network fees and account rent. This is the partner fee-payer path and does not use Kora.                     |
| `DEMO_STRATEGY_ID`           | No       | Pins one indexed strategy, including catalogue-only strategies that still support withdrawals. Otherwise picks the first active DeFi strategy that accepts direct USDC deposits. |
| `SOLANA_CLUSTER`             | No       | Defaults to `devnet`.                                                                                                                                                            |
| `SOLANA_RPC_URL`             | No       | RPC for wallet balance reads. Its genesis hash must match `SOLANA_CLUSTER`.                                                                                                      |

Northstar shows one strategy. Pin `DEMO_STRATEGY_ID` to the strategy you
deposited into to keep showing that position if the default changes.

## Validation

From the repository root:

```bash
pnpm -C examples/embedded-yield-bank test
pnpm -C examples/embedded-yield-bank typecheck
pnpm -C examples/embedded-yield-bank lint
pnpm -C examples/embedded-yield-bank build
```

Use devnet keys with the demo signer. A mainnet integration needs your
production wallet signing flow.

# Fireblocks BYOK QA on Developer Sandbox

Use this for the async provider path. SDP runs locally. Fireblocks runs at
`sandbox-api.fireblocks.io`, with `SOL_TEST` on Solana devnet. The project determines
the provider host. The tests accept no override for either host or network.

## Pick the evidence you need

| Command                     | What it proves                                                                                                      | Network effects                                                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `offline`                   | Approval controller, browser send guards, real dashboard components, Safe Proxy, adapter and API recovery tests     | Local test databases and mocked providers. No Fireblocks credentials.                                                                      |
| `login`, `csr`, `connect`   | Real dashboard login, CSR generation and resume, vault discovery and BYOK import                                    | Creates a local registration, connection and wallet. You register the Editor in Fireblocks.                                                |
| `preflight`                 | Correct project, devnet genesis, active BYOK wallet, vault ID, public key, SOL warning and disabled ownership check | Read-only checks                                                                                                                           |
| `review`                    | A real 1 USDC Earn preparation using the selected wallet                                                            | Creates an unsubmitted operation. No signature or broadcast.                                                                               |
| `rehearse`                  | Dashboard responses to approval waiting, deadline expiry, policy refusal and cancellation                           | Prepares real reviews. Playwright intercepts the submit click and supplies synthetic outcomes. No requests go to the provider for signing. |
| `walk --send-devnet RUN_ID` | Preflight, review, SOL payment, USDC payment, direct Earn deposit and instant withdrawal, in order                  | Four real devnet movements. Stops at the first failure.                                                                                    |

[Fireblocks Developer Sandbox](https://developers.fireblocks.com/docs/workspace-environments)
auto-approves requests that pass workspace policy. It can still block a request
before signing. It cannot prove a real quorum, deliberate delay beyond a
blockhash lifetime, human rejection, or cancellation during signing. A fast transaction may
never expose an approval prompt. The [original quorum suite](fireblocks-quorum.md)
remains available by separate explicit opt-in. **That live suite spends real mainnet SOL.**
The launcher clears its configuration and never selects it.

## Set up once

Use a clean checkout, Node 24.22.1 or newer, the repository's pnpm 10.16.0,
Docker Compose 2.24.4 or newer, and the team's development Doppler configuration.
The local API reads its own `.env.local` after process variables. The launcher
refuses that file to protect the dedicated database. Use a development Clerk
organization with an admin account, a Sandbox project, Fireblocks BYOK, Payments
and Earn enabled. An SDP operator can enable Fireblocks with the organization's
Clerk private metadata flag `sdp.providerOverrides.custody.fireblocks` set to
`true`. Keep the rest of the organization's metadata intact.

From the repository root, install dependencies once and start the stack.

```sh
pnpm install --frozen-lockfile
pnpm --filter sdp-web exec playwright install chromium
bash scripts/fireblocks-qa.sh offline
bash scripts/fireblocks-qa.sh start
```

The web app is at [localhost:3037](http://localhost:3037). The API, worker and
Safe Proxy use ports 8824, 8826 and 8828. Postgres and Redis use loopback ports
55476 and 56376 under Compose project `sdp-fireblocks-qa`. Run one checkout at
a time. The launcher uses the normal local migrations and worker. It clears
Kora endpoints and generates separate local peppers for API keys and BYOK
credential fingerprints. Keep both files in `.secrets/fireblocks-qa/` for the
lifetime of the QA database so retries use the same fingerprints. Do not copy
a production database or credential file into this stack.

The Compose database defaults to `sdp`. If you have created a separate database
in the same QA container, export `FIREBLOCKS_QA_DATABASE=sdp_<suffix>` in both
terminals before starting the stack and running the tests. The launcher and
the read-only Earn settlement check must use the same database.

In a second terminal, run the following from the same directory.

```sh
bash scripts/fireblocks-qa.sh login
```

Sign in in the Chromium window, finish onboarding, select the **Sandbox**
project, and open **Wallets**. The command checks the project with SDP, saves
the session privately and creates `~/.config/sdp-fireblocks-qa/sandbox.json`
without overwriting an existing fixture. Re-run login if the session expires.

## Register one Editor

1. In [Fireblocks Sandbox](https://sandbox.fireblocks.io), create a dedicated QA
   vault with a Solana test wallet. In `sandbox.json`, keep the generated
   `projectId` and set `vaultId` to the numeric vault ID as a string and
   `source` to that vault's SOL_TEST address. Give the vault a unique name.
2. Run `bash scripts/fireblocks-qa.sh csr`. It checks the setup instructions,
   downloads `~/.config/sdp-fireblocks-qa/sdp.csr`, reloads and checks that
   registration can resume. Register it within seven days.
3. In **Developer Center → API Users**, register **one Editor** named
   **SDP Sandbox QA** with this CSR. No Approver A/B/C, Signer API user,
   RAW signing permission, private key upload to SDP or new co-signer is
   needed for this suite. The Editor proposes. Fireblocks handles signing.
4. If the sandbox console only generates its own key pair, its API ID will not
   match Safe Proxy's key. An existing workspace administrator can check whether
   Fireblocks enables [Create API Key](https://fireblocks.readme.io/reference/createapiuser)
   with `csrPem` and the Editor role for this **sandbox**. If neither path is
   available, stop at registration and ask Fireblocks about external CSRs.
   Never give this harness an admin credential or a downloaded private key.
5. Once active, put the public API User ID in `editorId`. Run the following.
   If this exact wallet is already connected in the same local stack, skip
   registration and connection and run preflight.

```sh
bash scripts/fireblocks-qa.sh connect
bash scripts/fireblocks-qa.sh preflight
```

For both sides of the fee warning, run preflight below 0.01 native SOL and
again after funding. Allow balances to refresh. A balance above this threshold
does not guarantee enough for fees, nonce-related costs or rent. Use only test
assets. For a full run, fund the source with spare SOL_TEST and more than 1.01
devnet USDC. Use the devnet USDC mint
`4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`.

## Click through a funded test

Check the workspace's rules for one-time addresses before testing. If a transfer
or Solana program call is blocked, open its **Status explanation** in Fireblocks.
If it says one-time transactions are disabled, review **Settings → General →
One-time address transactions** with the sandbox administrator. Allowing them
permits non-whitelisted destinations across the workspace. The harness never
changes this setting. Confirm the earlier request failed without landing before
retrying it.

Create a QA contact in the same SDP project with a Solana address you control.
Use distinct contact, account and wallet labels. Use a funded destination with
a USDC account, allowed by Fireblocks. Open a devnet USDC strategy supporting
a direct deposit and instant withdrawal. Copy its strategy ID from the URL.
For example, the devnet Kamino Steakhouse USDC vault uses the program below
from [SDP's Kamino deployment constants](../../packages/sdp-types/src/kamino-programs.ts).
Check the active shelf and deployment before using another strategy.

Complete the fixture. The payment and Earn sections are optional until those
tests. A standalone withdrawal additionally needs `earn.positionId` from a
settled deposit. The full walk reads its own deposit receipt automatically.

```json
{
  "projectId": "prj_replace_with_the_saved_id",
  "vaultId": "0",
  "source": "REPLACE_WITH_SOL_TEST_ADDRESS",
  "editorId": "REPLACE_WITH_API_USER_ID",
  "payment": {
    "contact": "QA Recipient",
    "account": "Devnet recipient",
    "destination": "REPLACE_WITH_CONTROLLED_DESTINATION"
  },
  "earn": {
    "strategyId": "REPLACE_WITH_DEVNET_STRATEGY_ID",
    "program": "devkRngFnfp4gBc5a3LsadgbQKdPo8MSZ4prFiNSVmY"
  }
}
```

```sh
bash scripts/fireblocks-qa.sh review
bash scripts/fireblocks-qa.sh rehearse
# Run only when ready for all four real devnet movements.
bash scripts/fireblocks-qa.sh walk --send-devnet qa-001
```

For a single movement, replace `walk` with one of the commands below. Each
command opens Chromium and reviews the actual form. Avoid interacting while
the test runs. Keep the app terminal open throughout.

| Step       | Fixed intent                               | Success evidence                                                                                                                      |
| ---------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `sol`      | 0.001 SOL to the configured contact        | Transfer detail shows the Fireblocks ID and COMPLETED. Finalized system transfer matches both addresses and lamports.                 |
| `usdc`     | 0.01 devnet USDC to the same contact       | Same status checks and exact finalized token deltas for both owners.                                                                  |
| `deposit`  | 1 USDC from the vault                      | Reviewed intent, async worker evidence, delivered outcome, correct vault fee payer, nonce advance, configured program and USDC debit. |
| `withdraw` | 0.1 USDC requested from the bound position | Same execution checks and positive USDC proceeds. Queued or recovery routes require separate tests.                                   |

## Evidence and recovery

The client passes only the reviewed action ID and version to Earn submit. SDP
leaves nonce management, signing and broadcast to Fireblocks. The runner checks
the local `async` attempt's provider ID, approval deadline, source, connection,
verification status, signature and finalized slot against the operation and a
separate finalized devnet RPC read. The Playwright worker uses the shared
sandbox RPC pool, independently of SDP's receipt. The launcher supplies the
public devnet endpoint for the default slot when no default is configured.
The pool verifies genesis before reading the vault balance. On a cold endpoint,
preflight and payment or Earn steps still use two reads before submission,
one genesis probe and one balance read. CSR and connection setup now use
two reads instead of one so they can warn about an unfunded vault. Each
receipt poll still reads one transaction. Failover can add a genesis probe.

The receipt records the nonce account and fee in lamports.
A successful ordinary run does not cover swap-funded deposits,
queued redemptions, or every fee case. See the [rollout evidence still needed](../ops/fireblocks-byok.md#sandbox-evidence-still-required).

Each real send claims `~/.config/sdp-fireblocks-qa/RUN_ID-STEP.jsonl` before
forwarding the POST. The file includes the idempotency key and intent, followed
by available IDs and settlement evidence. If the browser closes, a response is
lost, or a check times out, **reconcile the original request** in SDP,
Fireblocks and the chain before considering another run. A new run ID permits
a new movement. A timeout or cancellation request cannot prove nonexecution.
Keep local sessions and receipts private. Share only redacted evidence.

The remaining offline tests cover proposal duplication, approval keys and votes,
invalid credentials and rotation, native transfer policy and address checks,
unknown creates, cancellation races, worker recovery, deadline enforcement,
finalized verification failures and refusal of synchronous signing. They cannot
establish that a live workspace applies the intended policy.

Stop the app terminal with Ctrl-C and run `bash scripts/fireblocks-qa.sh stop`.
This preserves the local volume, session and ignored Safe Proxy credential
store. Local Safe Proxy keeps its credentials in a plaintext file under
`.secrets/safe-proxy`. Protect the checkout and retire the QA API user in
Fireblocks before disposing of its local keys. Never commit the session,
credential store or receipts.

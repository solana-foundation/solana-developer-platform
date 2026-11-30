# 🔧 @sdp-api-integration

**Internal package** — End-to-end integration test suite for the SDP API. Most deterministic on-chain coverage runs against local Surfpool; live devnet/Kora is reserved for provider smoke tests.

## What is this?

This package contains integration tests that:

- Test deterministic API functionality against local Surfpool
- Keep small live-provider smoke coverage for Kora and hosted custody providers
- Verify token operations (mint, freeze, transfer)
- Validate payment flows with compliance screening
- Test wallet creation and management

**Not for external use** — these are maintainer-only tests.

## For SDP Team Members

### Prerequisites

- **Node dependencies installed** (`pnpm install`)
- **Local Postgres available** for API integration and browser E2E state
- **Privy account** with devnet credentials (`PRIVY_APP_ID`, `PRIVY_APP_SECRET`) for live-provider smoke and browser auth
- **Hosted Kora instance** (`KORA_DEVNET_URL`) only for the `Kora / Live Smoke` lane
- **SDP API running** (local or remote)

### Running Tests

```bash
# All integration tests
pnpm test:integration

# Kora smoke test only
pnpm kora:devnet:test

# Specific test file
pnpm --filter @sdp/api-integration test src/tests/mint.test.ts

# With specific custody provider
SIGNING_PROVIDER=privy pnpm test:integration

# Verbose output
pnpm test:integration -- --verbose
```

**Notes:**

- Surfpool-backed shards still sponsor through Kora; the harness swaps hosted Kora for a local Kora-compatible endpoint.
- Live Kora smoke validates Kora connectivity and fee-payer balance up front so it fails fast if Kora is unreachable or underfunded.
- The live smoke suite seeds tenant and API-key state, then initializes its own project-scoped Privy signer. Its signer-check simulation does not need a funded organization wallet. Other integration suites retain funded custody setup.

### Surfpool vs Live Kora Ownership

The default SDP CI split is local-first. New token, issuance, Mosaic, access, and browser tests should use the Surfpool-backed harness unless the behavior specifically depends on the hosted Kora provider or a live custody provider.

| Lane                   | CI job names                                                                              | Owns                                                                                                                                                         | Local command                                                                                                 |
| ---------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| Surfpool/local         | `Surfpool / Issuance`, `Surfpool / Mosaic`, `Surfpool / Token Flows`, `Surfpool / Access` | Deterministic API integration shards for token deploy/mint/burn/freeze, issuance endpoints, Mosaic flows, API-key/access scope, and local custody execution. | `pnpm kora:surfpool:integration -- <test-files...>`                                                           |
| Surfpool/local browser | `Dashboard E2E (Surfpool Local)`, `Issuance E2E (Surfpool Shards)`                        | Dashboard issuance, payments, wallet activity, and other browser flows that can run against the local API plus Surfpool.                                     | `pnpm kora:surfpool:run -- pnpm --filter sdp-web run test:e2e:dashboard` or `pnpm kora:surfpool:e2e:issuance` |
| Kora/devnet smoke      | `Kora / Live Smoke`                                                                       | Hosted Kora client/adapter checks and a signed signer-check simulation against live devnet.                                                                  | `pnpm kora:devnet:test`                                                                                       |

Keep the Kora/devnet smoke suite intentionally small. It proves that SDP can still talk to hosted Kora, obtain real signatures, and simulate a signer-check memo without broadcasting; token lifecycle behavior and dashboard activity rendering are already covered more deterministically in the Surfpool lanes.

### Environment Variables

Use Doppler (team members) or export manually:

**Required for live Kora/devnet smoke:**

- `SOLANA_RPC_URL` — Example: `https://api.devnet.solana.com`
- `KORA_DEVNET_URL` — Example: `https://your-kora-devnet-instance.us-central1.run.app`
- `PRIVY_APP_ID`
- `PRIVY_APP_SECRET`

**Required for Surfpool/local lanes:**

- `DATABASE_URL` — Defaults to `postgresql://sdp:sdp@127.0.0.1:5432/sdp` in local scripts.
- Doppler OIDC (`DOPPLER_CI_IDENTITY_ID` repository variable) — required in upstream CI for managed RPC/browser secrets; fork-safe local shards can run without it where CI says so.

**Optional:**

- `KORA_DEVNET_API_KEY` — Only required if your Kora endpoint requires API key auth.
- `KORA_MIN_BALANCE_LAMPORTS` — Preflight threshold for the Kora fee payer balance check.
- `SURFPOOL_REMOTE_RPC_URL` — Explicit upstream RPC for embedded Surfpool lazy account fetching.
- `SOLANA_RPC_CI_PREFERRED_PROVIDER` — Selects the managed RPC provider used as Surfpool's upstream.

```bash
# Solana RPC
SOLANA_RPC_URL=https://api.devnet.solana.com

# Fee-payer service (devnet)
KORA_DEVNET_URL=https://your-kora-devnet-instance.us-central1.run.app
# KORA_DEVNET_API_KEY=...

# Privy signer (default)
PRIVY_APP_ID=<your-privy-app-id>
PRIVY_APP_SECRET=<your-privy-secret>

# Or other custody providers
SIGNING_PROVIDER=coinbase_cdp
COINBASE_CDP_API_KEY_ID=...
COINBASE_CDP_API_KEY_SECRET=...
```

### Test Structure

```
src/
├── helpers/
│   ├── api-types.ts       # API response type helpers
│   ├── env.ts             # Environment variable loading
│   ├── integration.ts     # Shared test utilities
│   └── preflight.ts       # Kora/env preflight checks
├── tests/
│   ├── api-keys-flow.test.ts
│   ├── api-keys-rotation.test.ts
│   ├── burn.test.ts
│   ├── custody-local.test.ts
│   ├── deploy.test.ts
│   ├── dvp-settlement.test.ts
│   ├── freeze.test.ts
│   ├── issuance-crud.test.ts
│   ├── issuance-execute.test.ts
│   ├── issuance-prepare.test.ts
│   ├── kora-flow.test.ts
│   ├── kora.test.ts
│   ├── mint.test.ts
│   ├── mosaic-abl.test.ts
│   ├── mosaic-custom-mint.test.ts
│   ├── mosaic-templates.test.ts
│   ├── mosaic-token-acl.test.ts
│   └── payments-wallet-scope.test.ts
└── setup.ts
```

### Writing Integration Tests

```typescript
// src/tests/example.test.ts
import { describe, it, expect } from "vitest";
import { getEnv } from "../helpers/env";

describe("Example", () => {
  it("reads env", () => {
    const env = getEnv();
    expect(env.SOLANA_RPC_URL).toBeDefined();
  });
});
```

### Best Practices

- **Use fixtures for test data** — Don't hardcode addresses/IDs
- **Clean up resources** — Fund test wallets, then drain them after tests
- **Document custody provider requirements** — Note which tests need Privy vs CDP, etc.
- **Keep tests isolated** — Each test should be runnable independently
- **Use reasonable timeouts** — Devnet transactions can be slow

## Custody Provider Test Coverage

| Provider         | Status     | Notes                        |
| ---------------- | ---------- | ---------------------------- |
| **Privy**        | ✅ Full    | Fully tested, default signer |
| **Coinbase CDP** | ✅ Full    | Requires business account    |
| **Turnkey**      | ✅ Partial | Requires API key             |
| **Fireblocks**   | ⚠️ Partial | Requires business account    |
| **Para**         | ⚠️ Partial | Requires API key             |
| **Kora**         | ✅ Full    | Local devnet fee-payer       |

## Troubleshooting

### "PRIVY_APP_ID not set"

```bash
export PRIVY_APP_ID=your_app_id
export PRIVY_APP_SECRET=your_secret
```

### "Kora is not responding"

```bash
# Ensure Kora is running
pnpm kora:local:up

# Check connectivity (local devnet Kora)
curl http://127.0.0.1:18081/health
```

### Run regular Kora wiring against Surfpool

For local deterministic Kora-wired smoke coverage, use the Kora-compatible shim
with an embedded Surfpool `Surfnet` as its upstream Solana RPC:

```bash
pnpm kora:surfpool:up
pnpm kora:surfpool:test
pnpm kora:surfpool:down
```

This harness binds Kora to 18080, which the mainnet Kora that `pnpm dev` starts holds until `pnpm kora:local:down`; `pnpm kora:surfpool:up` refuses to start while it does, so run that first.

The test command still runs SDP through `KORA_DEVNET_URL=http://127.0.0.1:18080`;
only the JSON-RPC server behind that URL is local test infrastructure. It signs
with a test-only fee payer; SDP sends the signed transaction to the embedded
Surfnet RPC URL written by `pnpm kora:surfpool:up`. Embedded
Surfnet uses the same managed Solana RPC selection as the integration test
runner, including `SOLANA_RPC_CI_PREFERRED_PROVIDER`, as its
`SURFPOOL_REMOTE_RPC_URL`; set `SURFPOOL_REMOTE_RPC_URL` directly to override it.
At least one `SOLANA_RPC_<PROVIDER>_DEVNET_API_KEY_URL` must be set, and the
selected endpoint must serve devnet: Surfpool always forks devnet. When this command is run
under Doppler, the harness ignores Doppler's hosted `KORA_DEVNET_URL` / `KORA_MAINNET_URL` and uses
`http://127.0.0.1:18080` for the local Kora-compatible endpoint; set
`KORA_SURFPOOL_KORA_RPC_URL` to change that local endpoint. Use
`KORA_SURFPOOL_RUNTIME=cli` to validate against the Surfpool CLI sidecar instead.

### Surfpool/local shard failed

- Check `.secrets/kora-surfpool/surfpool.log` for embedded Surfpool startup failures.
- Check `.secrets/kora-surfpool/kora-shim.log` for local Kora-compatible JSON-RPC failures.
- Run `pnpm kora:surfpool:down` before retrying if a stale local process or port is suspected.
- If the failure mentions the local fee payer, rerun `pnpm kora:surfpool:up`; it generates `SIGNER_PRIVATE_KEY` when needed and funds the local fee payer with `KORA_FEE_PAYER_LAMPORTS`.
- If lazy account fetching is flaky, set `SOLANA_RPC_CI_PREFERRED_PROVIDER` to another provider, or set `SURFPOOL_REMOTE_RPC_URL` to an explicit devnet upstream RPC. Surfpool always forks devnet; there is no offline mode.

### Live Kora smoke failed

- Confirm `KORA_DEVNET_URL` points at the hosted devnet Kora service and that `KORA_DEVNET_API_KEY` is present when the service requires it.
- Check Kora health with `curl "$KORA_DEVNET_URL/health"` or `curl "$KORA_DEVNET_URL/liveness"`, depending on the deployed server.
- If preflight reports a low fee-payer balance, fund the hosted Kora payer before retrying. `KORA_MIN_BALANCE_LAMPORTS` controls the local preflight threshold.
- Keep new failures in this lane focused on hosted Kora/client/provider behavior. If the failure is token lifecycle or dashboard rendering, prefer moving the assertion to Surfpool/local coverage.

### Secret-backed browser or custody smoke failed

- Forked pull requests cannot authenticate to Doppler via OIDC, so secret-backed browser and live-provider smoke jobs intentionally skip there.
- For upstream branches, verify Doppler `dev_ci` has `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, `PRIVY_APP_ID`, and `PRIVY_APP_SECRET`.
- If Clerk auth fails before any Solana transaction runs, debug the browser E2E secret setup rather than the Surfpool harness.

### "Devnet airdrop failed"

- Airdrop limit is ~2 SOL per request
- Wait a few seconds between airdrop requests
- Use a fresh keypair if rate limited

### "Transaction timed out"

- Devnet can be slow; increase test timeout:

  ```typescript
  it("test", { timeout: 30000 }, async () => {
    // ...
  });
  ```

## Contributing

- Add tests for new API features
- Update this README if adding new test modules
- Ensure tests are isolated and repeatable
- Document which custody providers are required
- Clean up test wallets/accounts after tests

## Support

- **Test failures**: Check logs and Solana devnet status
- **Custody provider issues**: Refer to provider's devnet docs

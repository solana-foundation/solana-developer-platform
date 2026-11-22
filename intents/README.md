# Intents prototype

This workspace contains the registry compiler, planner, verifier, clients, and local development tools.
The protocol design is in [DESIGN.md](../packages/sdp-intents/DESIGN.md).

## Package organization

| Package | Source boundaries |
| :-- | :-- |
| `compiler` | Interface reading and writing use separate modules. Implementation assembly and validation share a `Build` context. |
| `planner` | Segment construction, simulation, and result checks are separate. Verification separates decoding, flows, messages, and transactions. |
| `message` | Wire messages, lookup tables, budgets, conversions, signed transactions, and landed keys are separate. |
| `client` | RPC orchestration, prepared plans, errors, signing, remote calls, and verification are separate. |
| `chain` | RPC operations and follower operations are separate. Only the follower can subscribe, pin, or list accounts. |
| `privacy-rings` | Connections, assets, balances, statements, wallets, prepared spends, and spend construction are separate. |
| `squads` | Address derivation, state readers, instructions, and vault transactions are separate. |
| `cli` | `commands/` holds command handlers. `definitions/` reads files. `publishing/` plans registry changes by subject. |
| `local-wallet` | `controllers/` declares routes. `requests/` parses HTTP data. `services/` signs, builds spends, and manages ring assets. |
| `test-provider` | Controllers extract typed deposits and formats. The provider builds and signs transactions. |
| `verifier-wasm` | `abi.rs` owns exported functions and memory. `verification.rs` runs verification steps. |
| `program-testing` | Documents, preparation, fixtures, simulation, verification, sending, and landed outputs are separate. |
| `bunker-text` | Public lifetime policy and private ring text share canonical rendering. View size assertions cover both pointer widths. |
| `service` | See the [service source guide](crates/service/README.md). |

The other packages already separate their subjects or contain one small subject:
`builder`, `bunker-proof`, `bunker-wire`, `check-call`, `engine`, `inner-intent`, `lighthouse`,
`private-earn-spike`, `prover-wasm`, `registry-client`, `render`, and `spec`.
The binary readers retain their existing views and allocation rules.

The [TypeScript verifier](../packages/sdp-intents-verifier/README.md) separates public types, verification,
WebAssembly memory, binary encoding, RPC, and response parsing.

## Compatibility and request boundaries

Public Rust names remain available at their existing paths. The TypeScript package retains its existing public entry point.
The Biome export rule excludes that one entry point because existing consumers use its named exports.

Local wallet and provider controllers use Serde contracts. Address, integer, signature, and byte parsing occurs at entry.
Public wallet methods that accept JSON remain adapters to the typed operations.
Malformed HTTP field types return structured `400` errors. Valid request and response formats remain the same.
The compiler retains its JSON reader because diagnostics require source locations and JSON pointers.

The TypeScript verifier parses unknown RPC and WebAssembly responses before it returns typed values.
Malformed responses fail with `VerifyError`. Runtime guards replace assertions about untrusted JSON.
RPC batching remains 100 addresses per request. The source organization adds no RPC calls or account reads.

The wallet-policy view has different native sizes on 32-bit and 64-bit targets.
Both sizes are pinned. Its 48-byte account format remains the same.

## Checks

Run the Rust checks from `intents/`:

```sh
cargo test --workspace --all-targets
cargo clippy --workspace --all-targets --all-features -- -D warnings
```

Run the program checks from `intents/programs/`:

```sh
cargo test -p registry -p bunker
cargo clippy -p sdp-intents-program-testing --all-targets --all-features -- -D warnings
```

Run the TypeScript checks from the repository root:

```sh
pnpm --filter @sdp/intents-verifier build:wasm
pnpm --filter @sdp/intents-verifier typecheck
pnpm --filter @sdp/intents-verifier lint
pnpm --filter @sdp/intents-verifier test
```

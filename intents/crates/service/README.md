# Intents service

The service exposes the local intents prototype over HTTP. It reads registry documents from the chain.

```text
src/
  lib.rs          Module declarations and public exports
  main.rs         Startup and command-line configuration
  state.rs        Shared service state
  controllers/    Route declarations and typed HTTP handlers, grouped by resource
  requests/       Serde request contracts
  http/           JSON extraction, response serialization, limits, metrics, and RPC budgets
  services/       Registry, wallet, planning, and intent operations
    intents/      Progress, execution, outcomes, versions, and flow bindings
    planning/     Plan construction, inputs, execution, references, and verification
```

Controllers extract typed requests and call service operations. Route declarations select a fixed RPC budget and metric name.
One middleware enforces the budget and records the result. The JSON response serializer reads the request's RPC counters.
This organization adds no RPC calls. Existing route budgets and concurrency limits remain the same.

Request types describe HTTP fields. Registry-defined inputs remain JSON because each interface defines their shape.
The compiler still validates these inputs and reports unknown plan fields with JSON pointers.
Malformed HTTP field types return `400 invalidRequest`. Compiler diagnostics return `422 invalidIntent`.
Valid request and response formats remain the same. Progress uses version 2.
The read endpoint applies `allowUnapproved` during registry resolution. It omits this HTTP field from compiled intent options.

Wallet resolution reads the chain before an operation uses a bunker signing authority.
Progress cannot deserialize an internal signer. Continuations resolve the wallet again.
The authorization checks do not depend on the controller or a client-provided signer.

Run checks from `intents/`:

```sh
cargo test -p sdp-intents-service -p sdp-intents-chain
cargo clippy -p sdp-intents-service --all-targets --all-features -- -D warnings
```

# ADR 0013: Earn withdrawals take one flow, and SDP picks the exit

- **Status:** Accepted
- **Date:** 2026-12-01
- **Deciders:** SDP engineering
- **Supersedes:** [ADR 0003](0003-veda-vault-withdrawals.md) §2, "Never auto-select a route"
- **Related:** [PR #3039](https://github.com/solana-foundation/solana-developer-platform/pull/3039); `apps/sdp-api/src/services/earn/strategy-queued-operations.service.ts`; `apps/sdp-api/src/services/earn/vault-refusals.ts`; [provider guide, "Add a withdrawal exit"](../../packages/sdp-earn/src/providers/AGENTS.md#add-a-withdrawal-exit)

## Context

Vaults leave in different ways. An instant exit pays out in the withdrawal's
own transaction. A delayed one pays out later: a provider order (WisdomTree,
Plume), an operator redemption at par (Hastra) or a solver queue (Veda).

ADR 0003 §2 left the choice to the holder. A Veda vault with both exits open
answered `select_option`, so Treasury users, Embedded Yield customers and every
API integrator had to choose between being paid now and joining a discounted
queue settled on someone else's schedule. Almost nobody wants the second while
the first is open, and every new delayed provider would have added another
branch for every caller to handle.

## Decision

1. **One flow for every vault.** `POST /v1/earn/withdraw` plans the exits a
   vault offers and prepares the first that works: the instant exit, then a
   provider order, a par redemption, the solver queue. The request names no
   route, and the caller reviews and signs the one SDP prepared.
2. **Fall back only on a refusal.** SDP tries the next exit only when the
   provider or its program refuses this one: a closed route, a blocking issue,
   a program rejection in simulation, a swap with no route
   (`VaultRouteRefusedError`). A caller fault or a slippage miss answers 400.
   An outage, a timeout or SDP's own rejected credential answers 503. Neither
   moves anyone onto a slower exit. `classifyWithdrawalRouteFailure` is the one
   place that decides.
3. **Delayed is labelled before signing.** The prepared route carries
   `settlement: "delayed"`, the dashboard says the payout arrives later, and
   the operation stays `settling` until SDP observes the payout.
4. **Providers join by capability, never by name.** Each exit kind is a
   capability in `@sdp/earn`, and the planner reads only capabilities and the
   shared error codes. Adding an instant or delayed exit needs no planner or
   route change.
5. **A choice remains only where outcomes differ in kind.** Recovering expired
   escrow and releasing a pending Hastra redemption return held assets instead
   of paying out, so they stay an explicit `select_option`, offered beside the
   exit SDP picked for the rest of the position.

## Consequences

- A vault that closes its instant exit sends new withdrawals to its delayed
  exit on its own, and the review shows `delayed`.
- Turning on `EARN_HASTRA_DEX_EXIT_ENABLED` makes Hastra's Jupiter exit, at
  market price, its default over par redemption. That flag is a routing
  decision now.
- The planner quotes each exit only when it reaches it, under its own deadline,
  so an instant withdrawal never quotes the queue and a slow exit can't starve
  the next one. A both-open Veda prepare dropped from 6 to 4 RPC requests.
- ADR 0002's exit safety is unchanged: no exit gains a money-in gate.

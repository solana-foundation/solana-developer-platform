# ADR 0013: Earn withdrawals take the best route by default, and the caller can take another

- **Status:** Accepted
- **Date:** 2026-12-02
- **Deciders:** SDP engineering
- **Supersedes:** [ADR 0003](0003-veda-vault-withdrawals.md) §2, "Never auto-select a route"
- **Related:** `packages/sdp-types/src/earn-withdrawal-routes.ts`; `planStrategyWithdrawal` and `selectStrategyWithdrawal` in `apps/sdp-api/src/services/earn/strategy-queued-operations.service.ts`; [provider guide, "Add a withdrawal route"](../../packages/sdp-earn/src/providers/AGENTS.md#add-a-withdrawal-route)

## Context

Strategies pay out in different ways. An instant exit pays in the withdrawal's
own transaction. A delayed one pays later: a provider order (Plume,
WisdomTree), a redemption at par (Hastra) or a solver queue (Veda). Tokenized
funds often have both: a market swap that pays now and an issuer redemption at
par or NAV that pays later.

ADR 0003 §2 made the caller choose whenever two routes were open
(`select_option`), before anything was signable. Every Treasury user, Embedded
Yield customer and API integrator had to pick between paid-now and paid-later
on each withdrawal, though nearly everyone wants paid-now while it's open.
Removing the choice outright (closed PR #3039) went too far the other way: a
fund holder could no longer redeem at par while a market swap was open.

## Decision

1. **One route table.** `EARN_WITHDRAWAL_ROUTES` in `@sdp/types` declares every
   route: its id, whether it pays out (`exit`) or gives back held assets
   (`recovery`), its settlement and its label. The API ranks routes by it, the
   withdraw request takes its exit ids, and the dashboard and docs name routes
   by it.
2. **SDP prepares the best open exit.** Instant before delayed, with no choice
   step. A strategy with one route takes it.
3. **The other routes stay one step away.** `terms.selectedOptionId` names the
   prepared option and `terms.options` lists it first, then every other open
   route with its quote; `intent.route` keeps what the request named. A caller
   takes another with `route` on `POST /v1/earn/withdraw`,
   or, for an SDP custody wallet, with `optionId` on refresh. An owner wallet
   can't switch on refresh, because it already holds the transaction
   (unchanged).
4. **SDP passes over a route only on a refusal.** A blocking issue, a provider
   refusal code or a missed minimum closes a route, and the walk logs
   `sdp_api_earn_withdrawal_route_closed` and moves on. A route SDP can't read
   stops the walk with its 503, so an outage never moves anyone onto a slower
   route. A route the caller names that's closed answers 400 with its reason;
   SDP never swaps in another. `selectStrategyWithdrawal` is the one place this
   is decided.
5. **A recovery is how a withdrawal is cancelled, never a way to withdraw.**
   Recovering expired escrow and releasing a pending Hastra redemption pay
   nothing, so `/withdraw` never offers one. While an operation says
   `canCancel`, `POST /v1/operations/{id}/cancel` prepares the recovery for that
   withdrawal as a new operation, reviewed and submitted like any other.
   (Amended 2026-12-22. Until then a withdrawal with a recovery on record
   answered `select_option`.)
6. **Routes join by capability, never provider name.** A provider joins an
   existing route by implementing its capability. A new kind of route adds one
   table row and its planner branch.

## Consequences

- A withdrawal with two open routes takes one call instead of a prepare and a
  refresh, so it plans once instead of twice. Each plan still reads every
  route's state and quotes each eligible route once, as before.
- Where `EARN_HASTRA_DEX_EXIT_ENABLED` is on, Hastra's Jupiter swap at the
  market price becomes the default and redemption at par the named
  alternative. That flag is now a routing decision.
- A Veda vault that closes instant withdrawals sends new withdrawals to its
  queue, labelled `delayed` before signing.
- A route that quotes but can't pay as it builds (a Veda vault short of instant
  liquidity runs a token account short only in simulation) answers 400 with
  `details.reason` `withdrawal_route_unavailable`, `details.route` and
  `details.routes` (`earnWithdrawalRouteUnavailableSchema` in `@sdp/types`),
  once SDP read the owner's shares live. An owner who asked for more shares
  than they hold, a delayed order, or any other build error keeps its error. There is no build-time fall-through: the
  caller, or a route button in the Treasury dialog, names another route.
- A swap Jupiter won't route (`SWAP_REFUSED`, its 4xx) closes that exit, so
  Hastra's redemption at par stays reachable. Jupiter's outage, a rejected key
  or a rate limit is `SWAP_UNAVAILABLE` and stops the walk with its 503,
  deposits included.
- Plume's instant redemption stays unoffered: it still settles across chains,
  so it isn't an instant route. Offering it is a new route row.
- `terms.selectedOptionId` and the intent's `route` are new keys under strict
  parsers (the dashboard's `earn-client.ts`, the API's `rowSchema`), so readers
  learned them before any revision writes them. A stored `route` parses as any
  id and only the request narrows it to the exits, so a revision still serving
  reads operations that name a route a newer one adds. Refreshing one prepared
  on that route answers 400 until a revision that implements it serves.
- ADR 0002's exit safety is unchanged: no exit gains a money-in gate.

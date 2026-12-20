# Verified invariant: the withdrawal routing rule

**Module:** `withdrawal-route-selection.ts` (this directory)
**Toolchain:** [LemmaScript](https://github.com/midspiral/LemmaScript) 0.6.24, Dafny backend
**Invariant class:** ordering + state-machine guarantee over money-movement path selection (ADR 0013)

## The invariant

`decideWithdrawalRoute` is SDP's one withdrawal routing rule (ADR 0013):
given what planning read for each exit and, optionally, the route a caller
named, it decides what a withdrawal prepares. Each `//@ ensures` clause in the
module is machine-checked by Dafny for **every** possible plan. Together they
pin:

1. **First open exit (automatic mode).** A decision that prepares an exit
   prepares an **open** exit, and every exit before it in the plan (the plan's
   order is SDP's preference: instant before delayed) was **closed** — no open
   exit was skipped.
2. **An outage never moves anyone onto a slower route (automatic mode).** The
   prepared exit never sits behind an `unreadable` exit: an exit SDP couldn't
   read stops the rule (a 503 to the caller) instead of letting SDP pick a
   later, slower exit. The same stop guards the choice menu: recoveries are
   never offered while an exit is unreadable.
3. **A recovery is never picked for the caller.** Without a named route the
   rule never prepares a recovery (one pays nothing); a recovery on record only
   ever leads to a "choose" menu — and never instead of the 503 an unreadable
   exit owes the caller.
4. **A named route is honored exactly.** When the caller names an exit, the
   prepared exit is the one named (even when a faster exit is open or an
   earlier one is unreadable — the caller may want the slower route on
   purpose); a named recovery is matched by its full choice id; a closed named
   exit is answered with **its own** reason. SDP never swaps in another route.
5. **Honest refusals and logs.** An automatic refusal happens only when every
   exit is closed (or none is planned); the decision's `toLog` lists exactly
   the closed exits the rule passed over, in plan order — so a slower payout is
   never silent — and is empty wherever the rule answers without a walk.

The prover verifies clauses 1–5 as postconditions of `decideWithdrawalRoute`
plus its two helpers (`otherOpenExits`, `closedIndexesBefore` ×
`recordsAt` via `passedOverBefore`), which build the alternatives list and the
passed-over log the clause 5 content claims rest on.

`selectStrategyWithdrawal` (strategy-queued-operations.service.ts) keeps the
side effects: it projects a live `StrategyWithdrawalPlan` onto
`PlannedExitFacts`, calls the verified decision, logs `toLog`, and maps
outcomes to API errors/option lists. Its defensive guards are unreachable
unless the projections and the verified module disagree — that mapping is
**tested** (unit tests), not proven.

## Proven vs. tested

- **Proven (Dafny, all inputs):** the five clauses above, in the exact shape of
  the `//@ ensures` annotations in `withdrawal-route-selection.ts`, including
  the alternatives list's completeness/order and the passed-over log's
  content/order/completeness.
- **Tested (fast-check property + unit, sampled):** the same clauses mirrored
  at runtime in `withdrawal-route-selection.property.test.ts`; the
  plan→facts projection and decision interpretation in
  `strategy-queued-operations.service.test.ts` (including the 503-over-slower-
  route and named-route cases).
- **Trusted, not modeled:** the route table (`@sdp/types/earn-withdrawal-routes`)
  — the verified rule reads route ids as opaque strings, so table order
  (instant before delayed) is a planner guarantee the prover doesn't re-check;
  `earnWithdrawalRouteOf`'s parsing of a named option (plain string split);
  error construction (400/503 mapping) and the log-event call in
  `selectStrategyWithdrawal`; the punctuation fix-up (`/[.!?]$/`) in the joined
  refusal message.

## Re-run

Prerequisites: `npm install -g lemmascript` and a Dafny ≥ 4.x binary on PATH
(Dafny 4.11.0 was used; its bundled `z3` must be executable).

```sh
lsc check --backend=dafny apps/sdp-api/src/services/earn/withdrawal-route-selection.ts
```

`lsc` regenerates `withdrawal-route-selection.dfy.gen` from the TypeScript,
checks the `.dfy` (proof source of truth) differs from it by **additions
only**, and runs `dafny verify`. Current result: **10 verified, 0 errors**.

After editing the TypeScript, run `lsc regen --backend=dafny <file>` to merge
the regeneration into the `.dfy` (never delete the `.dfy` — it carries the
proof additions; never edit `.dfy.gen`).

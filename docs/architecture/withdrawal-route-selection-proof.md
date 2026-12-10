# Formally Verified Withdrawal Routing (ADR 0013)

SDP has one withdrawal routing rule for every provider and every caller
([ADR 0013](../decisions/0013-earn-withdrawal-routes.md)). The rule is isolated as a pure
decision in
[`apps/sdp-api/src/services/earn/withdrawal-route-selection.ts`](../../apps/sdp-api/src/services/earn/withdrawal-route-selection.ts),
annotated with LemmaScript contracts, and machine-checked with Dafny. The service wrapper
`selectStrategyWithdrawal` (`strategy-queued-operations.service.ts`) performs the rule's
effects — logging closed exits and raising the errors — around the proven core.

## The invariant

1. **A recovery is prepared only when the caller named one, by its exact id.** SDP never picks
   a recovery by itself, because a recovery pays nothing.
2. **An unnamed withdrawal prepares the first open exit** in the plan's order — instant before
   delayed — and never passes over an open exit for a slower one.
3. **An exit SDP couldn't read stops the scan with a provider failure** (the sanitized 503), so
   an outage never moves anyone onto a slower route.
4. **A route the caller named is honored**: prepared when it is open, refused with its own
   reason when it is closed, and never silently swapped for another route.

## What is proven

`lsc check --backend=dafny` verifies every method in the module (13 top-level obligations,
0 errors) against these postconditions:

- `decideUnnamedWithdrawalRoute`:
  - a `prepare` decision's choice is a non-recovery, carried by an open exit, every exit before
    it is closed (the first open exit — no open exit is skipped), and every open _instant_ exit
    is the chosen one (instant before delayed);
  - a `provider-failure` decision's cause is an unreadable exit's, with no earlier unreadable
    exit (the scan stops at the first one);
  - with recoveries on record the decision is never `prepare`, and a `choose` answer names no
    unreadable exit (an unreadable exit is a 503, never dropped into the caller's choice list);
  - with no recoveries and every exit closed, the decision is `refuse`.
- `decideNamedWithdrawalRoute`:
  - an unresolvable request is refused; a named route's exit is prepared when (and only when)
    an open exit carries that route's id, refused otherwise, and a closed named exit is never
    swapped for an open one;
  - a named recovery is prepared only by its exact id, and only as a recovery;
  - a named exit whose outcome is unreadable is a provider failure, never a fallthrough.
- The helpers `openChoices` and `othersBeside` only ever return choices carried by open exits
  (`othersBeside` never the prepared one).

The proof is over a projected model: TS objects become Dafny datatypes and strings stay
strings, so the obligations above are about the decision's shape and routing, not about
Solana-side behavior.

## What is tested, not proven

- **`resolveNamedRoute` is `//@ extern`.** The `earnWithdrawalRouteOf` route-table search is
  outside the verified model; the proof treats it as one deterministic resolution and pins its
  real body with the shared route-table tests (`packages/sdp-types`).
- **The `requires` clauses are construction facts, not theorems.** The proofs assume
  `planStrategyWithdrawal` builds plans whose exits are best first (all instant exits before
  all delayed ones) with at most one exit per route id, whose open exits' choices carry their
  route's id and a non-recovery kind, and whose recovery choices carry the recovery kind.
  Those facts are pinned by the service's tests (`strategy-queued-operations.service.test.ts`).
- **The wrapper's effects are tested, not proven**: the exact log payloads for closed exits,
  the deferred-recovery failure before the 400, the exact error strings, and the sanitized 503.
- **Message content is unverified**: the proofs constrain _when_ a decision refuses, not the
  sentence it refuses with.
- **`choose` option order** (open exits in plan order, then recoveries) is by construction and
  test; the proven contract covers membership only.

The original selector's `internalError` guard for an outcome status the union type forbids
lives in the wrapper, as a pre-validation pass before the decision; the verified core is total
over the three real statuses.

## Re-running the proof

Requires the LemmaScript CLI (`lsc`, 0.6.20 was used) and Dafny 4.11.0 on `PATH`.

```sh
lsc check --backend=dafny            # batch over LemmaScript-files.txt
# or a single file:
lsc check --backend=dafny apps/sdp-api/src/services/earn/withdrawal-route-selection.ts
```

After editing the TypeScript, run `lsc regen --backend=dafny` on the file to regenerate
`withdrawal-route-selection.dfy.gen` and three-way merge the proof file. Hand edits to
`withdrawal-route-selection.dfy` must stay additions-only relative to `.dfy.gen` — never edit
the generated file, never delete the proof file, and never paper over an obligation with
`//@ assume`.

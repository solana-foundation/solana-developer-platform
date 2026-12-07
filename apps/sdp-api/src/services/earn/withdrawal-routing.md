# Verified withdrawal routing (`withdrawal-routing.ts`)

`selectStrategyWithdrawal` implements SDP's one withdrawal routing rule (ADR 0013): a
named route is honored exactly, SDP never prepares a recovery on its own, and on its
own SDP prepares the first open exit in plan order. The rule is isolated in
[`withdrawal-routing.ts`](./withdrawal-routing.ts) as a pure decision core — no throws,
no logs, no state — and **formally verified end to end with LemmaScript**
(`lsc`, Dafny backend). The service wrapper turns the decisions it returns into
selections, refusals and logs.

## The invariant

For every provider and every caller, `selectWithdrawalRoute` maintains:

1. **A named route is honored exactly.** An unknown route is refused
   (`unknown-route`). A named recovery is prepared only from the plan's recoveries
   with the caller's request id, else refused (`recovery-gone`). A named exit is
   prepared only while that exit is open, refused with its own answer when it isn't
   (`no-such-exit`, `exit-closed` with the exit's reason), and never silently
   switched for another route. An unreadable named exit stops with
   `named-unreadable` pointing at it.
2. **SDP never prepares a recovery on its own.** A prepared choice of recovery kind
   proves the caller named a recovery route. With recoveries on record and nothing
   named, the decision is always `choose` (or a `503`-shaped `unreadable`), never a
   preparation.
3. **On its own, SDP prepares the first open exit** in the plan's order (the
   planner's instant-before-delayed sort), every earlier exit closed, each one
   reported in `passedClosed`. An exit SDP couldn't read is never passed over: the
   decision stops with `unreadable` pointing at it, so an outage never silently
   moves anyone onto a slower route. All exits closed and none open leaves
   `all-closed`.

The caller's `choose` list is exactly the plan's open exit choices followed by the
plan's recoveries — the equality with `openChoices(plan) + plan.recoveries` is part
of the proof.

## What is proven, and what is only tested

Proven (Dafny checks every obligation on every change; nothing below is trusted to
tests):

- Every postcondition listed above, for all plans and callers, including the
  first-open-exit rule ("every earlier exit is closed"), the never-prepare-a-recovery
  rule, and the exact-content equality for the `choose` list.
- `openChoices(plan)` contains exactly the choices of the plan's open exits, in plan
  order (one element per open exit, each equal to that exit's choice).
- The decision core never touches the heap, the network or the clock (`//@ pure`).

Only tested (the property is real but sits outside the Tier-1 contract — do not
promote it to "proven" without adding it to the contract):

- `passedClosed`'s exact count and per-element route ids/reasons matching the exits
  stepped over, and its ordering.
- `alternatives` listing every other open exit in plan order (the contract pins the
  filter predicate and `openChoices`' order, which together determine both — the
  composition is checked by the tests, not by Dafny).
- Which unreadable exit the unnamed scan reports first, and the wrapper's 400/503
  translations of decisions into errors and log lines.

## The two well-formedness requirements

`selectWithdrawalRoute` requires, and the proof assumes:

- every open exit's choice is not of recovery kind;
- every recovery's choice is of recovery kind.

These are **maintained by the planner's construction, not verified there**: exit
choices are built only with the literals `"direct"` and `"queued"`, and recovery
choices only with `"recovery"`, in `strategy-queued-operations.service.ts`. If a new
exit builder is added there, keep its choice out of recovery kind; the decision core
then still guarantees the rule.

## Re-running the verification

```sh
PATH=<dafny-bin-dir>:$PATH lsc check --backend=dafny apps/sdp-api/src/services/earn/withdrawal-routing.ts
```

After any edit to `withdrawal-routing.ts`, run `lsc regen --backend=dafny` on it
first: `withdrawal-routing.dfy.gen` is regenerated and merged with the handwritten
proof in `withdrawal-routing.dfy`. Never edit the generated file; the diff between
`.dfy` and `.dfy.gen` must stay additions-only, and the `.dfy` file must never be
deleted.

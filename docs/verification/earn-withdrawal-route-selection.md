# Formally verifying the Earn withdrawal routing rule

SDP takes money out of an Earn strategy through the route
`selectStrategyWithdrawal` picks. [ADR 0013](../decisions/0013-earn-withdrawal-routes.md)
fixes that rule, and the parts that move money are now **formally verified**, not just
tested: for every combination of exit outcomes and recovery counts — not only the ones
the test suite samples — the decision provably holds.

## The invariant

For a withdrawal that named no route, given the exits in the order the planner read
them (best first) and the recoveries on record:

1. **A recovery is never prepared.** It pays nothing, so the caller chooses. With a
   recovery waiting, the walk answers `select_option`, and every unreadable exit
   anywhere is a 503 rather than a dropped option.
2. **The first open exit is prepared** — instant before delayed, by plan order — and
   every closed exit before it is passed over and logged, in order.
3. **An unreadable exit stops the walk.** It is never passed over for a slower route,
   so an outage never moves anyone onto one.
4. **The reasons error only answers when every exit is closed.**

## Where it lives

The decision is isolated, unchanged in behavior, from
`selectStrategyWithdrawal`
([`apps/sdp-api/src/services/earn/strategy-queued-operations.service.ts`](../../apps/sdp-api/src/services/earn/strategy-queued-operations.service.ts))
into the pure module
[`apps/sdp-api/src/services/earn/withdrawal-route-selection.ts`](../../apps/sdp-api/src/services/earn/withdrawal-route-selection.ts).
The service maps the plan's exit statuses in and the decision back out: it resolves the
chosen position to the live route, rethrows the named exit's unreadable cause, logs the
passed-over closed exits, and formats the reasons error. The named-route path
(`prepareNamedRoute`) is untouched.

The module carries the LemmaScript contract — `//@ verify`, six `//@ ensures`, and the
loop invariants — and no proof additions: the committed `.dfy` is identical to the
generated `.dfy.gen`, and no `//@ assume` appears anywhere.

## What is proven

`decideDefaultWithdrawalRoute` is verified for **all** inputs satisfying
`recoveryCount >= 0`, over every combination of `open` / `closed` / `unreadable` per
exit and any recovery count:

- `prepare` happens only with no recoveries, at the first open exit (every earlier
  exit closed), with the passed-over count equal to its position.
- `unreadable` names a real unreadable exit — the first non-closed one when no
  recovery waits, the first unreadable anywhere when one does.
- `offer` happens only with a recovery waiting and **no** unreadable exit anywhere.
- `closed` happens only when there is no recovery and **every** exit is closed.
- Conversely, with no recovery and a first open exit (all before it closed), the
  action **is** `prepare` — the walk never stops for anything else.

## What is tested, not proven

- **The planner's order.** `planStrategyWithdrawal` sorts exits by table rank. It is
  async with provider I/O, outside the verification model. The table's own order —
  the instant exit leading, delayed exits next, recoveries last — is pinned at compile
  time by `EARN_WITHDRAWAL_ROUTE_ORDER_PINNED` in
  [`packages/sdp-types/src/earn-withdrawal-routes.ts`](../../packages/sdp-types/src/earn-withdrawal-routes.ts)
  (a type-level pin, not a LemmaScript proof), and the end-to-end order is covered by
  the service's unit tests.
- **The named-route path.** `prepareNamedRoute` resolves a caller-named route and is
  covered by unit tests only.
- **The reasons error's wording** — deduplication, punctuation, joining — stays
  service-side and is covered by unit tests.

## Re-running it

With Node 20+ and [Dafny](https://dafny.org) 4.x on PATH:

```sh
npm install -g lemmascript@latest
lsc check --backend=dafny apps/sdp-api/src/services/earn/withdrawal-route-selection.ts
```

`lsc check` regenerates `withdrawal-route-selection.dfy.gen`, checks the `.dfy` diff
against it is additions-only, and runs Dafny's verifier. Verified with
lemmascript 0.6.22 and Dafny 4.11.0. After editing the TypeScript, run
`lsc regen --backend=dafny` on the file to three-way-merge the generated proof file —
never delete the `.dfy`, and never edit generated files by hand.

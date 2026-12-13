# Formally verified: the auto withdrawal-routing rule (ADR 0013)

What is verified, what is only tested, and how to re-run it.

## The invariant

ADR 0013 (`docs/decisions/0013-earn-withdrawal-routes.md`) fixes one routing
rule for every Earn withdrawal that names no route. The rule lives in
`decideAutoWithdrawalRoute` in
[`apps/sdp-api/src/services/earn/withdrawal-route-selection.ts`](../../apps/sdp-api/src/services/earn/withdrawal-route-selection.ts),
a pure decision core with LemmaScript (`//@`) annotations, verified with the
Dafny backend:

1. **The first open exit is prepared** — in `plan.exits` order, which
   `planStrategyWithdrawal` sorts into route-table order (instant before
   delayed). No earlier exit is open, and no earlier exit is unreadable: a
   route SDP can't read stops the walk (its 503) instead of letting anyone
   onto a slower one. Every closed exit passed over is logged for the caller,
   with its route id and its own reason.
2. **A recovery is never picked for the caller.** A recovery on record turns
   the withdrawal into a `choose` (the caller must pick, because a recovery
   pays nothing), and a prepared choice is never a recovery choice.
3. **A refusal means every exit is closed**, and conversely: with no recovery
   waiting and some exit not closed, the walk answers `prepare` or
   `vaultUnavailable` — it never refuses past a route it could have taken.
4. **The prepared route's own option is listed first** in the menu
   (`options[0] === choice.option`), and a recovery is reviewed alone (a
   one-option menu).

## Proven vs tested

**Proven** (Dafny, both batch and `--isolate-assertions` modes, zero errors):
everything the module's `//@ ensures` clauses state, including the four
points above as far as they are stated there, the exit walk's
`closedBefore` log completeness (one entry per closed exit passed over,
in order, carrying the exit's own route id and reason), the
`vaultUnavailable` index pointing at an unreadable exit with no earlier
unreadable one, and the refusal-message/exit-state correspondence.

**Tested, not proven** — pinned by unit tests instead
(`withdrawal-route-selection.test.ts`, and the "withdrawal routing decisions
over hand-built plans" block in `strategy-queued-operations.service.test.ts`):

- **The menu's remaining entries** come from open exits other than the
  prepared one (a closed route's option is never offered). The proof of this
  half chains two membership contracts (`openExitChoices`, then
  `choicesOtherThan`) and does not verify stably under Dafny's
  `--isolate-assertions` mode, so the clause is not claimed in the
  annotations. The behavior is real and pinned by tests; only its formal
  statement was dropped.
- **Plan well-formedness** (stated as `requires`): exit choices are never
  recovery choices, `plan.exits` is in route-table order. That is
  `planStrategyWithdrawal`'s construction — it sorts exits by
  `earnWithdrawalRouteRank` and builds recovery choices only as `kind:
  "recovery"` — covered by the service's tests, not by this module.
- **The adapter mapping** in `strategy-queued-operations.service.ts`
  (`selectStrategyWithdrawal`): the pure decision's cases map to the API's
  400 (refusal message, with a deferred recovery read taking precedence),
  503 (the unreadable exit's cause), `choose` and `prepare` responses, plus
  the closed-route log events.

## Re-running

```sh
cd apps/sdp-api/src/services/earn
export PATH=/path/to/dafny:$PATH   # Dafny 4.7.0; z3 on the PATH
lsc check --backend=dafny withdrawal-route-selection.ts
```

- `lsc` is the LemmaScript CLI (`npm install -g lemmascript`); it re-derives
  `.dfy.gen` from the annotated TypeScript, three-way-merges it into
  `withdrawal-route-selection.dfy`, and runs Dafny.
- Under stricter review, also run the isolated mode, which checks every
  assertion as its own obligation:
  `dafny verify --standard-libraries --isolate-assertions withdrawal-route-selection.dfy`.
- Never edit `withdrawal-route-selection.dfy.gen` (generated) or delete the
  `.dfy` file. Hand edits to the `.dfy` must stay **additions-only** relative
  to `.dfy.gen` (proof hints such as the `assert` lines in
  `decideAutoWithdrawalRoute`); the `lsc` merge enforces this and fails a
  diff that rewrites generated lines. There is no `//@ assume` or
  `//@ axiom` anywhere in the artifact.

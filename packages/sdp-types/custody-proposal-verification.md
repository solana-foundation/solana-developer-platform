# Verifying the custody proposal state machine

`src/custody-proposal-machine.ts` is the pure custody proposal state machine
that guards money movement: it decides, for one normalized event against one
persisted proposal state, the only legal next state (or a rejection), plus the
audit and payment effects to persist. Its persisted-state invariant is
enforced by the zod schema in `./custody-proposals.ts` on every read, and by
`evaluateCustodyProposalTransition` on every write.

That invariant, and the reducer's transition-table discipline, are formally
verified with
[LemmaScript](https://github.com/lemmascript) against the Dafny backend:

```sh
export PATH="/home/cutbow/.local/opt/dafny:$PATH"   # Dafny 4.11
lsc check --backend=dafny packages/sdp-types/src/custody-proposal-machine.ts
```

`lsc regen` regenerates `custody-proposal-machine.dfy.gen` from the
TypeScript and three-way-merges the hand proof layer in
`custody-proposal-machine.dfy` (the `.dfy` may only ever add lines over the
`.dfy.gen`). `lsc check` exits non-zero on any Dafny error *or warning*, so a
green run re-proves everything below.

## What is verified

Three theorems, quantified over the reducer's reachable fragment — states
satisfying `reducerInductiveState` (below) — with the event legal for the
state per the transition tables:

1. **Table agreement.** For every accepted decision
   (`decisionAgreesWithTables`): the next phase lies in the event's
   provider-table targets and the next authorization state lies in the
   event's authorization-table targets. The runtime backstop throw in
   `transitionCustodyProposal` ("The custody proposal reducer violated its
   transition table") is therefore unreachable on the reachable fragment.
2. **Rejections are never silent.** A decision without a next state always
   names a non-empty rejection reason.
3. **Inductiveness.** Every accepted decision's next state again satisfies
   `reducerInductiveState`, so the fragment is closed under the reducer —
   this is the preservation theorem for the persisted-state invariant.

The proof layer (`custody-proposal-machine.dfy`) discharges these with
per-authorization staged-claim lemmas (`*StagedClaimInvariant`,
`CancelRequestedPhasePending`) that pin the one phase row a
`cancel_requested` event can start from, plus explicit case-splits in
`cancellationDecision_ensures` where the prover would otherwise face an
aggregated case explosion.

## What the invariant is (and is not)

`stateInvariantViolation` mirrors the schema's `superRefine` clauses: the
phase/authorization product, refusal/alert/requested-time pairing, the
cancellation progress clauses, and the transaction-identity rules. Two
pieces of the true persisted-state invariant live outside it:

- **The schema's `cancelAttempt` bounds.** The zod schema enforces
  `z.number().int().min(0).max(CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT)` per
  field, which the pure mirror does not restate. A negative attempt counter
  satisfies every clause above, yet its staged claim would advance the
  counter into a state the progress clauses reject — the inductiveness
  theorem is false over `stateInvariantViolation` alone (Dafny finds the
  counterexample). `reducerInductiveState` therefore folds the bounds in;
  they hold of the initial state, every schema-accepted state, and every
  accepted result.
- **Reachability.** The invariant alone admits two
  schema-valid-but-unreachable states: decline evidence retained under
  `authorized` or `refused` authority (`orphanedDeclineEvidence`). On each,
  one accepted transition (`admission_refused`/`signature_withheld` on the
  former shape, `cancel_requested` on the latter) persists a state the
  schema rejects on the next read. No event sequence reaches either shape
  from `createCustodyProposalState()`; the theorems require
  `orphanedDeclineEvidence` to be false, which is exactly the reachable
  fragment.

## What is tested, not proven

`apps/sdp-api/src/services/payments/custody-proposal-tables.test.ts` pins
the verified model to the runtime data it was extracted from:

- the phase-property predicates, the valid phase/authorization products, and
  the transition tables agree with the exhaustive switch-functions the
  verifier reasons about;
- an exhaustive sweep over every schema-admissible abstract state × event
  (154,704 pairs, 26,202 accepted, both kinds) re-runs theorems 1–3 through
  the public wrapper and asserts the accepted count — a drift detector that
  forces a conscious re-pin whenever the tables or the event space change;
- a breadth-first walk from the initial state (every event sequence of
  length ≤ 4) never leaves the reachable fragment.

The runtime backstop throw itself is exercised only by these tests and the
`custody-proposal-state.test.ts` suite, not by the verifier: it guards
callers that bypass the schema, outside the verified model.

## Findings caught on the way

The consistency sweep found two places where the hand-written
switch-functions had drifted from the verbatim tables, each accepting a
transition HEAD rejected: `submission_claimed` from a `submitting` phase,
and every event from `completed` on `sign_only` (whose foreign outcome phase
it is). Both were fixed to mirror the tables; the pinned accepted count
exists so such a drift cannot land again unnoticed.

## Deliberate shape changes

- `Date.parse` is uninterpreted in the model (`{:axiom}`): the verifier
  cannot evaluate timestamps, so the cancellation retry cooldown and absence
  horizon branches stay opaque and both gate branches are proven (a rejected
  gate result is inductive trivially, a staged claim via the staged-claim
  lemmas).
- Dead paths are fail-closed instead of throwing: the reducer's
  `observed_absent` "no first observation" arm and the cancellation gate
  return rejections, so the verified chain stays total. The reducer's
  `default` arm is gone — the event union is closed and the switch is
  exhaustive, which is exactly what the emitted Dafny match checks.
- The old `Partial<Record>` tables gave compile-time key checking that the
  exhaustive switch-functions now carry; the consistency tests pin the two
  representations to each other, and `lsc check` pins the switch-functions
  to the theorems.

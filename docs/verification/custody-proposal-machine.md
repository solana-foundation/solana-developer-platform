# Verified invariant: the custody-proposal state machine

The custody-proposal reducer (`packages/sdp-types/src/custody-proposals.ts`) advances durable
proposal state through guarded transitions. Every read of that state goes through a fail-closed
zod re-check — the API's custody-proposal repository parses each row back through
`custodyProposalStateSchema` (`apps/sdp-api/src/db/repositories/custody-proposal-lifecycle.ts`) —
so any state the reducer can produce must parse back through the schema or proposal reads break.

This note describes the machine module extracted so that property could be checked with a proof
assistant, what was proved, and what was honestly left out of the proved claim.

## The invariant

`stateInvariantViolation(state) === undefined` (defined in
`packages/sdp-types/src/custody-proposal-machine.ts`, mirrored by the zod schema in
`custody-proposals.ts`): a state's provider phase and authorization state are mutually consistent,
cancellation progress fields are present exactly when their authority state demands them, identity
presence matches the phase, and an `absent` phase carries its first-missing timestamp. The schema's
per-field refinements enforce the same conditions when a row is read back.

## What was verified, and what was not

**The bare invariant alone is NOT inductive.** Running the reduction with only
`stateInvariantViolation(state) === undefined` as the pre-condition produces a genuine Dafny
counterexample:

- Start from a *schema-valid* state that the reducer never produces but an older writer could have
  persisted: `authorizationState: "refused"` with a recorded decline
  (`cancelDeclinedAt !== null`, `cancelAttempt >= 1`).
- Step it with `cancel_requested` after the retry cooldown. The reducer accepts (a refused
  proposal may stage a cancellation), and the next state has
  `authorizationState: "cancel_requested"` while `cancelDeclinedAt` is still set.
- That next state violates the invariant's own clause *"Initial cancellation progress cannot
  contain a previous decline"* — i.e. the row would fail the fail-closed re-check on its next
  read, so the proposal's persisted state can no longer be read back.

The witness is pinned as a test in
`apps/sdp-api/src/services/payments/custody-proposal-machine.test.ts` ("documents the
counterexample outside the hypothesis"). It is a legacy-data hazard, not a reducer bug: from a
freshly created proposal, no event sequence reaches a declined refusal, so production writes never
enter the counterexample state.

**The proved theorem is the reachability-scoped version.** Define

```
stateSatisfiesReachabilityHypothesis(state) ⇔
    stateInvariantViolation(state) === undefined          // the fail-closed invariant
  ∧ 0 ≤ state.cancelAttempt ≤ CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT
  ∧ (state.authorizationState ∈ {authorized, refused} ⇒ state.cancelDeclinedAt === null)
```

Then: every state reachable from `createCustodyProposalState()` through the machine's guarded
steps satisfies the hypothesis — so every state the reducer advances parses back through the
durable schema. The hypothesis deliberately strengthens the bare invariant rather than weakening
the property to something vacuous; the counterexample above is excluded by its third conjunct and
documented in a test, not hidden.

## Where the proof lives

- `packages/sdp-types/src/custody-proposal-machine.ts` — the isolated, side-effect-free model:
  state type, invariant, per-table model accessors, and the reducer (`reduceCustodyProposal`,
  `observed`, `cancellation`) plus the guarded `stepCustodyProposal` and the shipped
  `transitionCustodyProposal` adapter. All carry Dafny contracts.
- `packages/sdp-types/src/custody-proposal-machine.dfy.gen` / `.dfy` — the generated Dafny and the
  proof artifact. The `.dfy` is additions-only over the `.dfy.gen` (never delete or modify
  generated lines); it contains four hand lemmas (`DeclinedProgressFacts`,
  `InitialCancelProgressFacts`, `StagedClaimPreservesInvariant`, `StagedClaimPreservesTables`),
  proof hints in the `cancel_requested` arm, and a `ReplayPreservesHypothesis` method that replays
  an arbitrary event sequence from the fresh state with the hypothesis as its loop invariant.
- `custody-proposals.ts` keeps the shipped tables and zod schemas verbatim and re-exports the
  machine's functions. A compile-time alignment check pins the machine's types to the tables', and
  `apps/sdp-api/src/services/payments/custody-proposal-machine.test.ts` pins every model accessor
  to its table row, so the verified model and the shipped reducer cannot drift apart silently.

## Re-running the verification

Requires LemmaScript 0.6.26+ (`npm i -g lemmascript`, provides `lsc`) and Dafny 4.11 on the PATH:

```sh
export PATH=/tmp/opencode/dafny:$PATH
lsc check --backend=dafny packages/sdp-types/src/custody-proposal-machine.ts
# Dafny program verifier finished with 15 verified, 0 errors
```

If the TS file changes, `lsc gen` regenerates the `.dfy.gen` and the `.dfy` must be brought back
under it additions-only (the hand lemmas and the replay method live only in the `.dfy`).

## Verification shortcuts to know about

- `parseCustodyProposalTimestamp` (i.e. `Date.parse`) is `//@ extern` — Dafny models wall-clock
  strings opaquely. The theorem is therefore relative to the reducer's *own* timestamp arithmetic
  being consistent, which the retry-cooldown guard re-checks at runtime.
- The replay method is a proof artifact, not shipped code: LemmaScript can only call lemmas from
  lemmas, so the induction over an event sequence is a plain Dafny `method` that no runtime path
  compiles to.

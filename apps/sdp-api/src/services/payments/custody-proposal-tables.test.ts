import {
  CUSTODY_PROPOSAL_AUTHORIZATION_STATES,
  CUSTODY_PROPOSAL_AUTHORIZATION_TRANSITIONS,
  CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT,
  CUSTODY_PROPOSAL_OBSERVED_PHASES,
  CUSTODY_PROPOSAL_PROVIDER_PHASE_PROPERTIES,
  CUSTODY_PROPOSAL_PROVIDER_PHASES,
  CUSTODY_PROPOSAL_PROVIDER_TRANSITIONS_BY_KIND,
  CUSTODY_PROPOSAL_VALID_AUTHORIZATION_STATES_BY_PHASE,
  type CustodyProposalAuthorizationState,
  type CustodyProposalEvent,
  type CustodyProposalKind,
  type CustodyProposalProviderPhase,
  type CustodyProposalState,
  createCustodyProposalState,
  isCancellableCustodyProposalPhase,
  isTerminalCustodyProposalPhase,
  orphanedDeclineEvidence,
  phaseIdentity,
  reducerInductiveState,
  stateInvariantViolation,
  transitionCustodyProposal,
} from "@sdp/types/custody-proposal-machine";
import { describe, expect, it } from "vitest";

/**
 * Consistency tests for the formally verified custody proposal machine
 * (`packages/sdp-types/src/custody-proposal-machine.ts`, verified with
 * `lsc check --backend=dafny`; see
 * `packages/sdp-types/custody-proposal-verification.md`).
 *
 * The transition tables are verbatim runtime data the verifier reads as
 * uninterpreted axioms; the verified logic lives in exhaustive
 * switch-functions. These tests pin the two representations to each other
 * and re-run, exhaustively, the two claims the verifier proves about the
 * reachable fragment:
 *
 * 1. on a state satisfying {@link reducerInductiveState}, no accepted
 *    transition throws the runtime backstop, and every accepted decision's
 *    next phase and authorization state lie in the transition-table targets
 *    of its event (`decisionAgreesWithTables`);
 * 2. {@link reducerInductiveState} itself is inductive: every accepted
 *    transition's next state satisfies it again — the persisted-state
 *    invariant plus the schema's `cancelAttempt` bounds, minus the
 *    schema-valid-but-unreachable orphaned-decline shapes
 *    ({@link orphanedDeclineEvidence}).
 *
 * The abstract state space below sweeps every field combination the schema
 * admits, so these are exhaustive checks over the model, not sampled ones.
 */

// Symbolic timestamps: A < B (cancellation retry cooldown elapsed) < C
// (absence horizon elapsed).
const A = "2026-01-01T00:00:00.000Z";
const B = "2026-01-01T00:10:00.000Z";
const C = "2026-01-01T02:00:00.000Z";
const ATS = [A, B, C];

const REFUSAL = { at: A, reason: "policy", message: "refused" };

function* abstractStates(): Generator<CustodyProposalState> {
  for (const providerPhase of CUSTODY_PROPOSAL_PROVIDER_PHASES)
    for (const authorizationState of CUSTODY_PROPOSAL_AUTHORIZATION_STATES)
      for (const cancelAttempt of [0, 1, 2])
        for (const cancelRequestedAt of [null, A, B])
          for (const cancelDeclinedAt of [null, A])
            for (const cancelAcknowledgedAt of [null, A])
              for (const refusal of [null, REFUSAL])
                for (const alertedAt of [null, A])
                  for (const providerTransactionId of [null, "tx1"])
                    for (const firstMissingAt of [null, A])
                      yield {
                        providerPhase,
                        authorizationState,
                        providerTransactionId,
                        providerStatus: providerTransactionId === null ? null : "pending",
                        providerSubStatus: null,
                        submissionStartedAt: null,
                        firstMissingAt,
                        refusal,
                        cancelAttempt,
                        cancelRequestedAt,
                        cancelDeclinedAt,
                        cancelAcknowledgedAt,
                        alertedAt,
                      };
}

function* abstractEvents(): Generator<CustodyProposalEvent> {
  for (const at of ATS) {
    yield { type: "submission_claimed", at };
    yield { type: "submission_refused", at, error: "e" };
    yield { type: "observed_absent", at };
    yield { type: "admission_refused", at, reason: "policy", message: "m" };
    yield { type: "signature_withheld", at };
    yield { type: "cancel_requested", at };
    yield { type: "cancel_accepted", at };
    yield { type: "cancel_ambiguous", at };
    yield { type: "cancel_declined", at };
    yield { type: "alert_delivered", at };
    for (const phase of CUSTODY_PROPOSAL_OBSERVED_PHASES)
      for (const providerTransactionId of ["tx1", "tx2"]) {
        yield {
          type: "observed",
          at,
          phase,
          providerTransactionId,
          providerStatus: "pending",
          providerSubStatus: null,
        };
      }
  }
}

const KINDS: CustodyProposalKind[] = ["transfer", "sign_only"];

type ProviderTable = Record<
  CustodyProposalKind,
  Record<string, Record<string, readonly string[] | undefined>>
>;
type AuthorizationTable = Record<string, Record<string, readonly string[] | undefined>>;

const PROVIDER_TABLE = CUSTODY_PROPOSAL_PROVIDER_TRANSITIONS_BY_KIND as unknown as ProviderTable;
const AUTHORIZATION_TABLE =
  CUSTODY_PROPOSAL_AUTHORIZATION_TRANSITIONS as unknown as AuthorizationTable;

describe("custody proposal machine consistency", () => {
  it("pins the phase property predicates to the provider phase property table", () => {
    for (const phase of CUSTODY_PROPOSAL_PROVIDER_PHASES) {
      const properties = CUSTODY_PROPOSAL_PROVIDER_PHASE_PROPERTIES[phase];
      expect(phaseIdentity(phase)).toBe(properties.identity);
      expect(isTerminalCustodyProposalPhase(phase)).toBe(properties.terminal);
      expect(isCancellableCustodyProposalPhase(phase)).toBe(properties.cancellable);
    }
  });

  it("pins the valid provider/authorization products to the phase table", () => {
    for (const phase of CUSTODY_PROPOSAL_PROVIDER_PHASES) {
      for (const authorizationState of CUSTODY_PROPOSAL_AUTHORIZATION_STATES) {
        const state = {
          ...createCustodyProposalState(),
          providerPhase: phase,
          authorizationState,
        };
        // The product clause is the invariant's first check, so its message
        // distinguishes an invalid product from any later violation.
        const violation = stateInvariantViolation(state);
        const inTable = (
          CUSTODY_PROPOSAL_VALID_AUTHORIZATION_STATES_BY_PHASE[
            phase
          ] as readonly CustodyProposalAuthorizationState[]
        ).includes(authorizationState);
        expect(violation === "Invalid provider/authorization state").toBe(!inTable);
      }
    }
  });

  it("keeps every accepted transition inside the transition-table targets", () => {
    let checked = 0;
    let accepted = 0;
    for (const kind of KINDS) {
      for (const state of abstractStates()) {
        if (!reducerInductiveState(state)) continue;
        for (const event of abstractEvents()) {
          checked++;
          const result = transitionCustodyProposal(kind, state, event);
          if ("rejected" in result) continue;
          accepted++;
          const providerRow = PROVIDER_TABLE[kind][state.providerPhase]?.[event.type];
          const authorizationRow = AUTHORIZATION_TABLE[state.authorizationState]?.[event.type];
          expect(providerRow).toBeDefined();
          expect(providerRow).toContain(result.next.providerPhase);
          expect(authorizationRow).toContain(result.next.authorizationState);
        }
      }
    }
    // Pinned model size: any change to the tables or the event space shifts
    // these counts and must be re-pinned consciously, together with the
    // verified model and its proof.
    expect(accepted).toBe(26_202);
    expect(checked).toBe(154_704);
  });

  it("preserves the reachable-fragment invariant over every state and event", () => {
    let checked = 0;
    let accepted = 0;
    for (const kind of KINDS) {
      for (const state of abstractStates()) {
        if (!reducerInductiveState(state)) continue;
        for (const event of abstractEvents()) {
          checked++;
          const result = transitionCustodyProposal(kind, state, event);
          if ("rejected" in result) continue;
          accepted++;
          const violation = stateInvariantViolation(result.next);
          expect(violation).toBeUndefined();
          expect(orphanedDeclineEvidence(result.next)).toBe(false);
          expect(result.next.cancelAttempt).toBeGreaterThanOrEqual(0);
          expect(result.next.cancelAttempt).toBeLessThanOrEqual(
            CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT
          );
          expect(reducerInductiveState(result.next)).toBe(true);
        }
      }
    }
    expect(accepted).toBe(26_202);
    expect(checked).toBe(154_704);
  });

  it("never reaches an orphaned-decline state from the reducer's initial state", () => {
    // Exhaustive over every event sequence of length <= 4 from the initial
    // state; the verifier's inductiveness theorem covers all lengths, so
    // this pins the concrete initial state against the abstract model.
    const seen = new Set<string>();
    const maxDepth = 4;
    expect(reducerInductiveState(createCustodyProposalState())).toBe(true);
    let frontier: CustodyProposalState[] = [createCustodyProposalState()];
    for (let depth = 0; depth < maxDepth; depth++) {
      const nextFrontier: CustodyProposalState[] = [];
      for (const state of frontier) {
        for (const kind of KINDS) {
          for (const event of abstractEvents()) {
            const result = transitionCustodyProposal(kind, state, event);
            if ("rejected" in result) continue;
            expect(reducerInductiveState(result.next)).toBe(true);
            expect(orphanedDeclineEvidence(result.next)).toBe(false);
            const key = JSON.stringify(result.next);
            if (!seen.has(key)) {
              seen.add(key);
              nextFrontier.push(result.next);
            }
          }
        }
      }
      frontier = nextFrontier;
    }
    // The reachable fragment is nontrivial.
    expect(seen.size).toBeGreaterThan(50);
  });
});

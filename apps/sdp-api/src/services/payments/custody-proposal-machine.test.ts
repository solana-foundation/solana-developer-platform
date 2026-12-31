import {
  CUSTODY_PROPOSAL_AUTHORIZATION_STATES,
  CUSTODY_PROPOSAL_AUTHORIZATION_TRANSITIONS,
  CUSTODY_PROPOSAL_CANCELLATION_READY_AUTHORIZATION_STATES,
  CUSTODY_PROPOSAL_OBSERVED_PHASES,
  CUSTODY_PROPOSAL_OBSERVED_PHASES_BY_KIND,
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
  custodyProposalStateSchema,
  isCancellableCustodyProposalPhase,
  isTerminalCustodyProposalPhase,
  transitionCustodyProposal,
} from "@sdp/types/custody-proposals";
import {
  modelAuthorizationTargetsFor,
  modelKindObserves,
  modelNextAuthorizationAfterCancelRequested,
  modelPhaseForbidsIdentity,
  modelPhaseRequiresIdentity,
  modelProviderRowExists,
  modelProviderTargetsFor,
  modelValidAuthorizationStatesFor,
  stateSatisfiesReachabilityHypothesis,
  type CustodyProposalObservedPhase,
} from "@sdp/types/custody-proposal-machine";
import { describe, expect, it } from "vitest";

const START = "2026-11-12T12:00:00.000Z";
const RETRY = "2026-11-12T12:06:00.000Z";

const EVENT_TYPES: CustodyProposalEvent["type"][] = [
  "submission_claimed",
  "submission_refused",
  "observed",
  "observed_absent",
  "admission_refused",
  "signature_withheld",
  "cancel_requested",
  "cancel_accepted",
  "cancel_ambiguous",
  "cancel_declined",
  "alert_delivered",
];

const KINDS: CustodyProposalKind[] = ["transfer", "sign_only"];

describe("custody proposal machine model matches its shipped tables", () => {
  it("pins the per-phase authorization lists", () => {
    for (const phase of CUSTODY_PROPOSAL_PROVIDER_PHASES) {
      expect(modelValidAuthorizationStatesFor(phase)).toEqual(
        CUSTODY_PROPOSAL_VALID_AUTHORIZATION_STATES_BY_PHASE[phase]
      );
    }
  });

  it("pins the phase properties", () => {
    for (const phase of CUSTODY_PROPOSAL_PROVIDER_PHASES) {
      const properties = CUSTODY_PROPOSAL_PROVIDER_PHASE_PROPERTIES[phase];
      expect(modelPhaseRequiresIdentity(phase)).toBe(properties.identity === "required");
      expect(modelPhaseForbidsIdentity(phase)).toBe(properties.identity === "absent");
      expect(isTerminalCustodyProposalPhase(phase)).toBe(properties.terminal);
      expect(isCancellableCustodyProposalPhase(phase)).toBe(properties.cancellable);
    }
  });

  it("pins the provider table rows", () => {
    type ProviderRow = Partial<
      Record<CustodyProposalEvent["type"], readonly CustodyProposalProviderPhase[]>
    >;
    for (const kind of KINDS) {
      // A kind's table names only the phases it can store; the others are absent.
      const table = CUSTODY_PROPOSAL_PROVIDER_TRANSITIONS_BY_KIND[kind] as unknown as Record<
        CustodyProposalProviderPhase,
        ProviderRow | undefined
      >;
      for (const phase of CUSTODY_PROPOSAL_PROVIDER_PHASES) {
        const row = table[phase];
        expect(modelProviderRowExists(kind, phase)).toBe(row !== undefined);
        for (const eventType of EVENT_TYPES) {
          expect(modelProviderTargetsFor(kind, phase, eventType)).toEqual(
            row === undefined ? undefined : row[eventType]
          );
        }
      }
    }
  });

  it("pins the kind observation rules", () => {
    for (const kind of KINDS) {
      const observed = CUSTODY_PROPOSAL_OBSERVED_PHASES_BY_KIND[
        kind
      ] as readonly CustodyProposalObservedPhase[];
      for (const phase of CUSTODY_PROPOSAL_OBSERVED_PHASES) {
        expect(modelKindObserves(kind, phase)).toBe(observed.includes(phase));
      }
    }
  });

  it("pins the authorization table rows", () => {
    for (const authorizationState of CUSTODY_PROPOSAL_AUTHORIZATION_STATES) {
      const row = CUSTODY_PROPOSAL_AUTHORIZATION_TRANSITIONS[authorizationState];
      for (const eventType of EVENT_TYPES) {
        expect(modelAuthorizationTargetsFor(authorizationState, eventType)).toEqual(
          row[eventType as keyof typeof row]
        );
      }
    }
  });

  it("pins the staged-claim authorization mapping", () => {
    for (const authorizationState of CUSTODY_PROPOSAL_CANCELLATION_READY_AUTHORIZATION_STATES) {
      expect(modelNextAuthorizationAfterCancelRequested(authorizationState)).toBe(
        CUSTODY_PROPOSAL_AUTHORIZATION_TRANSITIONS[authorizationState].cancel_requested[0]
      );
    }
  });
});

describe("custody proposal machine reachability hypothesis", () => {
  it("holds for a fresh proposal state and its accepted transitions", () => {
    const start = createCustodyProposalState();
    expect(stateSatisfiesReachabilityHypothesis(start)).toBe(true);
    const claimed = transitionCustodyProposal("transfer", start, {
      type: "submission_claimed",
      at: START,
    });
    if ("rejected" in claimed) throw new Error(claimed.rejected);
    expect(stateSatisfiesReachabilityHypothesis(claimed.next)).toBe(true);
    expect(custodyProposalStateSchema.parse(claimed.next)).toEqual(claimed.next);
  });

  it("documents the counterexample outside the hypothesis: a legacy refused row with a recorded decline can transition past the fail-closed re-check", () => {
    // A schema-valid state the reducer never produces (an older writer could
    // have recorded a decline while the authority was still `refused`). The
    // bare invariant accepts it, so the reachability hypothesis exists to
    // exclude it — and stepping it with `cancel_requested` after the cooldown
    // produces a state the durable schema rejects on its next read.
    const legacyRefusedWithDecline: CustodyProposalState = {
      providerPhase: "pending",
      authorizationState: "refused",
      providerTransactionId: "provider-transaction-1",
      providerStatus: "pending",
      providerSubStatus: null,
      submissionStartedAt: START,
      firstMissingAt: null,
      refusal: { at: START, reason: "policy", message: "refused before acceptance" },
      cancelAttempt: 1,
      cancelRequestedAt: START,
      cancelDeclinedAt: START,
      cancelAcknowledgedAt: null,
      alertedAt: null,
    };
    expect(custodyProposalStateSchema.parse(legacyRefusedWithDecline)).toEqual(
      legacyRefusedWithDecline
    );
    expect(stateSatisfiesReachabilityHypothesis(legacyRefusedWithDecline)).toBe(false);

    const result = transitionCustodyProposal("transfer", legacyRefusedWithDecline, {
      type: "cancel_requested",
      at: RETRY,
    });
    if ("rejected" in result) throw new Error(result.rejected);
    expect(result.next.authorizationState).toBe("cancel_requested");
    expect(stateSatisfiesReachabilityHypothesis(result.next)).toBe(false);
    expect(
      custodyProposalStateSchema.safeParse(result.next).error?.issues.some(
        (issue) => issue.message === "Initial cancellation progress cannot contain a previous decline"
      )
    ).toBe(true);
  });
});

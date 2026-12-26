/**
 * The custody proposal decision machine: the pure, dependency-free core of
 * `./custody-proposals`. Every function here is a total function over
 * `CustodyProposalState` and `CustodyProposalEvent` — no I/O, no clock, no
 * zod — so the reducer can be reasoned about (and formally verified) on its
 * own. The persistence-facing module `./custody-proposals` layers the zod
 * schemas on top and re-exports this module's API.
 *
 * Verified invariants (LemmaScript, `lsc check --backend=dafny
 * custody-proposal-machine.ts`): for every state satisfying
 * {@link reducerInductiveState} — the persisted-state invariant
 * ({@link stateInvariantViolation} === undefined, the same predicate the zod
 * schema enforces at the persistence boundary) plus the schema's
 * `cancelAttempt` bounds, restricted to the reducer's reachable fragment
 * (see {@link orphanedDeclineEvidence}) — and every event, a transition that
 * is *accepted* by {@link evaluateCustodyProposalTransition} produces a next
 * state that satisfies the invariant again, a rejected transition names a
 * reason, and the decision's resulting phase/authorization always lie in the
 * transition tables for the event (`decisionAgreesWithTables`), which is
 * exactly the condition under which the runtime assertion in
 * {@link transitionCustodyProposal} cannot fire. The proof artifacts live
 * next to this file (`custody-proposal-machine.dfy`); the finding that
 * narrowed the verified invariant to the reachable fragment is documented in
 * `../custody-proposal-verification.md`. Re-run with `lsc check
 * --backend=dafny custody-proposal-machine.ts`.
 *
 * The table knowledge the reducer and the gatekeeper check against is encoded
 * twice on purpose: the exported `CUSTODY_PROPOSAL_*` record tables are the
 * reference data the tests and migration tooling iterate, while the verified
 * logic reads total switch functions (`providerTransitionTargets`,
 * `authorizationTransitionTargets`, ...) that the extractor can lower to
 * exhaustive datatype matches. `custody-proposal-tables.test.ts` pins both
 * encodings to each other exhaustively, so they cannot drift apart.
 *
 * Refactor notes (behavior-preserving): the reducer's per-branch results are
 * carried in the flat {@link CustodyProposalDecision} record instead of the
 * `{next} | {rejected}` union, so the decision logic is free of union
 * construction and can be verified; {@link transitionCustodyProposal} maps the
 * decision to the public union unchanged. The `default: never` arms of the
 * original switches are gone: the switches are exhaustive over their literal
 * unions, so those arms were unreachable dead code (they threw or returned a
 * `never` value that TypeScript promises cannot exist). Table lookups are
 * total switch functions, so the `undefined` guards that the original needed
 * around partial `Record` reads disappear where the type system already
 * guaranteed them; the guards that remain on the event/authorization rows are
 * the ones the original enforced at runtime.
 */

export const CUSTODY_PROPOSAL_KINDS = ["transfer", "sign_only"] as const;
export type CustodyProposalKind = "transfer" | "sign_only";

/** Provider progress, independent of SDP's continuing authorization decision. */
export const CUSTODY_PROPOSAL_PROVIDER_PHASES = [
  "unsent",
  "submitting",
  "absent",
  "pending",
  "executing",
  "completed",
  "signed",
  "failed",
  "cancelled",
  "not_sent",
  "never_accepted",
] as const;

export type CustodyProposalProviderPhase =
  | "unsent"
  | "submitting"
  | "absent"
  | "pending"
  | "executing"
  | "completed"
  | "signed"
  | "failed"
  | "cancelled"
  | "not_sent"
  | "never_accepted";

/** Provider phases that still require observation, including ambiguous submission. */
export const CUSTODY_PROPOSAL_ACTIVE_PHASES = [
  "unsent",
  "submitting",
  "absent",
  "pending",
  "executing",
] as const;

/** Provider acceptance was recorded and observation can still advance the proposal. */
export const CUSTODY_PROPOSAL_ACCEPTED_ACTIVE_PHASES = [
  "pending",
  "executing",
] as const;

/** Missing-provider progress retains its first authenticated absence observation. */
export type CustodyProposalMissingPhase = "absent" | "never_accepted";

export const CUSTODY_PROPOSAL_MISSING_PHASES: readonly CustodyProposalMissingPhase[] = [
  "absent",
  "never_accepted",
];

/** Terminal observations cannot be replaced by a later observation. */
export const CUSTODY_PROPOSAL_TERMINAL_PHASES = [
  "completed",
  "signed",
  "failed",
  "cancelled",
  "not_sent",
  "never_accepted",
] as const;

/** Adapters map only explicitly cancellable provider statuses to pending. */
export const CUSTODY_PROPOSAL_CANCELLABLE_PHASES = [
  "pending",
] as const;

/** A local pre-send refusal is legal only before an accepted provider transaction. */
export const CUSTODY_PROPOSAL_SUBMISSION_REFUSABLE_PHASES = [
  "unsent",
  "submitting",
  "absent",
] as const;

/** Sticky authority decisions and durable cancellation/alert delivery progress. */
export const CUSTODY_PROPOSAL_AUTHORIZATION_STATES = [
  "authorized",
  "refused",
  "cancel_requested",
  "cancel_ambiguous",
  "cancel_declined",
  "cancel_retry_requested",
  "cancel_retry_ambiguous",
  "cancel_acknowledged",
  "committed_after_refusal",
  "refusal_alerted",
] as const;

export type CustodyProposalAuthorizationState =
  | "authorized"
  | "refused"
  | "cancel_requested"
  | "cancel_ambiguous"
  | "cancel_declined"
  | "cancel_retry_requested"
  | "cancel_retry_ambiguous"
  | "cancel_acknowledged"
  | "committed_after_refusal"
  | "refusal_alerted";

/** Authorization states that can stage a cancellation after their retry cooldown. */
export const CUSTODY_PROPOSAL_CANCELLATION_READY_AUTHORIZATION_STATES = [
  "refused",
  "cancel_requested",
  "cancel_ambiguous",
  "cancel_declined",
  "cancel_retry_requested",
  "cancel_retry_ambiguous",
] as const;

export type CustodyProposalCancellationReadyAuthorizationState =
  | "refused"
  | "cancel_requested"
  | "cancel_ambiguous"
  | "cancel_declined"
  | "cancel_retry_requested"
  | "cancel_retry_ambiguous";

/** A definitive result can still arrive for the current cancellation attempt. */
export const CUSTODY_PROPOSAL_CANCELLATION_IN_FLIGHT_AUTHORIZATION_STATES = [
  "cancel_requested",
  "cancel_ambiguous",
  "cancel_retry_requested",
  "cancel_retry_ambiguous",
] as const;

/** Completed refusals leave the outbox by changing to refusal_alerted. */
export const CUSTODY_PROPOSAL_UNALERTED_AUTHORIZATION_STATES = [
  "committed_after_refusal",
] as const;

/** PostgreSQL INTEGER bound; cancellation claims reject before overflowing it. */
export const CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT = 2_147_483_647;

/** Normalized provider observations accepted by the transition function. */
export const CUSTODY_PROPOSAL_OBSERVED_PHASES = [
  "pending",
  "executing",
  "completed",
  "signed",
  "failed",
  "cancelled",
] as const;

export type CustodyProposalObservedPhase =
  | "pending"
  | "executing"
  | "completed"
  | "signed"
  | "failed"
  | "cancelled";

/**
 * Why a sign-only request ended without a signature: the wallet's policy refused it, the provider
 * blocked it for another reason of its own setup, an approver ended it, or the provider failed.
 */
export const CUSTODY_SIGNING_FAILURE_REASONS = [
  "policy",
  "blocked",
  "approver",
  "provider",
] as const;

export type CustodySigningFailureReason = "policy" | "blocked" | "approver" | "provider";

/** System audit outcomes emitted by one successful proposal transition. */
export const CUSTODY_PROPOSAL_AUDIT_EVENTS = [
  "proposal_refused",
  "proposal_cancellation_requested",
  "proposal_cancellation_accepted",
  "proposal_cancellation_declined",
  "proposal_refusal_alerted",
] as const;

/** A provider's progress in the custody proposal lifecycle. */
export type CustodyProposalAuditEvent =
  | "proposal_refused"
  | "proposal_cancellation_requested"
  | "proposal_cancellation_accepted"
  | "proposal_cancellation_declined"
  | "proposal_refusal_alerted";

/** The first refusal is retained even if the principal later regains access. */
export interface CustodyProposalRefusal {
  at: string;
  reason: string;
  message: string;
}

/** Provider-neutral durable state, validated by `./custody-proposals` before use. */
export interface CustodyProposalState {
  providerPhase: CustodyProposalProviderPhase;
  authorizationState: CustodyProposalAuthorizationState;
  providerTransactionId: string | null;
  providerStatus: string | null;
  providerSubStatus: string | null;
  submissionStartedAt: string | null;
  firstMissingAt: string | null;
  refusal: CustodyProposalRefusal | null;
  /** Monotonic cancellation claim identity; zero means no recorded attempt. */
  cancelAttempt: number;
  /** Latest durable cancellation attempt, including calls with an ambiguous result. */
  cancelRequestedAt: string | null;
  /** First definitive cancellation decline; ambiguous attempts never set it. */
  cancelDeclinedAt: string | null;
  cancelAcknowledgedAt: string | null;
  alertedAt: string | null;
}

/** Events contain facts; the reducer alone determines their legal consequences. */
export type CustodyProposalEvent =
  | { type: "submission_claimed"; at: string }
  | { type: "submission_refused"; at: string; error: string }
  | {
      type: "observed";
      at: string;
      phase: CustodyProposalObservedPhase;
      providerTransactionId: string;
      providerStatus: string;
      providerSubStatus: string | null;
    }
  | { type: "observed_absent"; at: string }
  | { type: "admission_refused"; at: string; reason: string; message: string }
  | { type: "signature_withheld"; at: string }
  | { type: "cancel_requested"; at: string }
  | { type: "cancel_accepted"; at: string }
  | { type: "cancel_ambiguous"; at: string }
  | { type: "cancel_declined"; at: string }
  | { type: "alert_delivered"; at: string };

/** External effects describe durable work, never I/O inside the state transaction. */
export type CustodyProposalEffect =
  | { type: "audit"; event: CustodyProposalAuditEvent }
  | { type: "payment_status"; status: "processing" | "confirmed" | "failed" }
  | { type: "close_audit_intent"; outcome: "success" | "failure" };

/** A transition rejection leaves every durable field unchanged. */
export type CustodyProposalTransition =
  | { next: CustodyProposalState; effects: readonly CustodyProposalEffect[] }
  | { rejected: string };

/**
 * The reducer's per-branch result, in a shape the verifier can construct: the
 * next state (null when the transition is rejected), the rejection reason
 * (empty when accepted), and the audit/payment effects to persist.
 */
export interface CustodyProposalDecision {
  next: CustodyProposalState | null;
  rejected: string;
  effects: readonly CustodyProposalEffect[];
}

/** Absence is conclusive only after repeated reads and without an accepted provider ID. */
export const CUSTODY_PROPOSAL_ABSENCE_HORIZON_MS = 24 * 60 * 60 * 1000;

/** Declined or ambiguous cancellations retry at most once per five minutes. */
export const CUSTODY_PROPOSAL_CANCELLATION_RETRY_INTERVAL_MS = 5 * 60 * 1000;

/** Starts an unclaimed proposal without assuming a provider accepted anything. */
export function createCustodyProposalState(): CustodyProposalState {
  //@ verify
  //@ ensures \result.providerPhase === "unsent"
  //@ ensures \result.authorizationState === "authorized"
  //@ ensures \result.refusal === null && \result.alertedAt === null
  //@ ensures \result.cancelAttempt === 0 && \result.cancelRequestedAt === null
  //@ ensures \result.providerTransactionId === null && \result.firstMissingAt === null
  return {
    providerPhase: "unsent",
    authorizationState: "authorized",
    providerTransactionId: null,
    providerStatus: null,
    providerSubStatus: null,
    submissionStartedAt: null,
    firstMissingAt: null,
    refusal: null,
    cancelAttempt: 0,
    cancelRequestedAt: null,
    cancelDeclinedAt: null,
    cancelAcknowledgedAt: null,
    alertedAt: null,
  };
}

/**
 * `Date.parse`, as an opaque deterministic function. The invariant-preservation
 * proof does not depend on the values it returns (a horizon comparison only
 * selects between two next states that are both invariant-satisfying), so the
 * axiom is uninterpreted: everything that does not need timestamp arithmetic
 * is proven without assuming anything about it.
 */
export function parseTimestamp(iso: string): number {
  //@ extern
  return Date.parse(iso);
}

type EventType = CustodyProposalEvent["type"];

type AuthorizationTransitions = Readonly<
  Record<
    CustodyProposalAuthorizationState,
    Partial<Record<EventType, readonly CustodyProposalAuthorizationState[]>>
  >
> &
  Readonly<
    Record<
      CustodyProposalCancellationReadyAuthorizationState,
      { cancel_requested: readonly [CustodyProposalAuthorizationState] }
    >
  >;

//@ skip
function continuingAuthorization<State extends CustodyProposalAuthorizationState>(state: State) {
  return {
    observed: [state, "committed_after_refusal"],
    observed_absent: [state],
    admission_refused: [state],
  } as const;
}

// ---------------------------------------------------------------------------
// Reference tables (runtime data for tests, migrations and the zod layer).
//
// Copied verbatim from the previous single-module implementation so the
// exported data is bit-identical. The verified logic does not read these;
// it reads the total switch functions below, which
// custody-proposal-tables.test.ts pins to these tables exhaustively.
// ---------------------------------------------------------------------------

/** Every authorization state names its legal events and resulting states. */
//@ skip
export const CUSTODY_PROPOSAL_AUTHORIZATION_TRANSITIONS = {
  authorized: {
    submission_claimed: ["authorized"],
    submission_refused: ["authorized"],
    observed: ["authorized"],
    observed_absent: ["authorized"],
    admission_refused: ["refused"],
    signature_withheld: ["refused"],
  },
  refused: {
    ...continuingAuthorization("refused"),
    submission_refused: ["refused"],
    cancel_requested: ["cancel_requested"],
  },
  cancel_requested: {
    ...continuingAuthorization("cancel_requested"),
    cancel_requested: ["cancel_requested"],
    cancel_accepted: ["cancel_acknowledged"],
    cancel_ambiguous: ["cancel_ambiguous"],
    cancel_declined: ["cancel_declined"],
  },
  cancel_ambiguous: {
    ...continuingAuthorization("cancel_ambiguous"),
    cancel_requested: ["cancel_requested"],
    cancel_accepted: ["cancel_acknowledged"],
    cancel_ambiguous: ["cancel_ambiguous"],
    cancel_declined: ["cancel_declined"],
  },
  cancel_declined: {
    ...continuingAuthorization("cancel_declined"),
    cancel_requested: ["cancel_retry_requested"],
    cancel_declined: ["cancel_declined"],
  },
  cancel_retry_requested: {
    ...continuingAuthorization("cancel_retry_requested"),
    cancel_requested: ["cancel_retry_requested"],
    cancel_accepted: ["cancel_acknowledged"],
    cancel_ambiguous: ["cancel_retry_ambiguous"],
    cancel_declined: ["cancel_declined"],
  },
  cancel_retry_ambiguous: {
    ...continuingAuthorization("cancel_retry_ambiguous"),
    cancel_requested: ["cancel_retry_requested"],
    cancel_accepted: ["cancel_acknowledged"],
    cancel_ambiguous: ["cancel_retry_ambiguous"],
    cancel_declined: ["cancel_declined"],
  },
  cancel_acknowledged: {
    ...continuingAuthorization("cancel_acknowledged"),
    cancel_accepted: ["cancel_acknowledged"],
  },
  committed_after_refusal: {
    observed: ["committed_after_refusal"],
    alert_delivered: ["refusal_alerted"],
  },
  refusal_alerted: { observed: ["refusal_alerted"], alert_delivered: ["refusal_alerted"] },
} as const satisfies AuthorizationTransitions;

/** Normalized observations each kind accepts; a kind never observes the other's outcome. */
//@ skip
export const CUSTODY_PROPOSAL_OBSERVED_PHASES_BY_KIND = {
  transfer: ["pending", "executing", "completed", "failed", "cancelled"],
  sign_only: ["pending", "executing", "signed", "failed", "cancelled"],
} as const satisfies Record<
  CustodyProposalKind,
  readonly (typeof CUSTODY_PROPOSAL_OBSERVED_PHASES)[number][]
>;

//@ skip
function acceptedProviderTransitions<
  Phase extends (typeof CUSTODY_PROPOSAL_ACCEPTED_ACTIVE_PHASES)[number],
>(phase: Phase, kind: CustodyProposalKind) {
  return {
    observed: CUSTODY_PROPOSAL_OBSERVED_PHASES_BY_KIND[kind],
    observed_absent: [phase],
    cancel_accepted: [phase],
    cancel_ambiguous: [phase],
    cancel_declined: [phase],
  } as const;
}

/** The terminal provider outcome foreign to each kind; only the other kind can store it. */
//@ skip
const CUSTODY_PROPOSAL_FOREIGN_OUTCOME_PHASES_BY_KIND = {
  transfer: "signed",
  sign_only: "completed",
} as const satisfies Record<CustodyProposalKind, CustodyProposalProviderPhase>;

type ProviderPhaseTransitions = Partial<Record<EventType, readonly CustodyProposalProviderPhase[]>>;
type ProviderTransitionsFor<Kind extends CustodyProposalKind> = Readonly<
  Record<
    Exclude<
      CustodyProposalProviderPhase,
      (typeof CUSTODY_PROPOSAL_FOREIGN_OUTCOME_PHASES_BY_KIND)[Kind]
    >,
    ProviderPhaseTransitions
  >
>;

/** Every provider phase names its legal events and resulting phases for its kind. */
//@ skip
export const CUSTODY_PROPOSAL_PROVIDER_TRANSITIONS_BY_KIND = {
  transfer: {
    unsent: {
      submission_claimed: ["submitting"],
      submission_refused: ["not_sent"],
      observed: CUSTODY_PROPOSAL_OBSERVED_PHASES_BY_KIND.transfer,
      observed_absent: ["absent"],
    },
    submitting: {
      submission_refused: ["not_sent"],
      observed: CUSTODY_PROPOSAL_OBSERVED_PHASES_BY_KIND.transfer,
      observed_absent: ["absent"],
    },
    absent: {
      submission_refused: ["not_sent"],
      observed: CUSTODY_PROPOSAL_OBSERVED_PHASES_BY_KIND.transfer,
      observed_absent: CUSTODY_PROPOSAL_MISSING_PHASES,
    },
    pending: {
      ...acceptedProviderTransitions("pending", "transfer"),
      admission_refused: ["pending"],
      cancel_requested: ["pending"],
    },
    executing: acceptedProviderTransitions("executing", "transfer"),
    completed: { observed: ["completed"], alert_delivered: ["completed"] },
    failed: { observed: ["failed"] },
    cancelled: { observed: ["cancelled"] },
    not_sent: {},
    never_accepted: {},
  },
  sign_only: {
    unsent: {
      submission_claimed: ["submitting"],
      submission_refused: ["not_sent"],
      observed: CUSTODY_PROPOSAL_OBSERVED_PHASES_BY_KIND.sign_only,
      observed_absent: ["absent"],
      // Stopping a live sign-only request withholds a signature instead of failing it.
      admission_refused: ["unsent"],
    },
    submitting: {
      submission_refused: ["not_sent"],
      observed: CUSTODY_PROPOSAL_OBSERVED_PHASES_BY_KIND.sign_only,
      observed_absent: ["absent"],
      admission_refused: ["submitting"],
    },
    absent: {
      submission_refused: ["not_sent"],
      observed: CUSTODY_PROPOSAL_OBSERVED_PHASES_BY_KIND.sign_only,
      observed_absent: CUSTODY_PROPOSAL_MISSING_PHASES,
      admission_refused: ["absent"],
    },
    pending: {
      ...acceptedProviderTransitions("pending", "sign_only"),
      admission_refused: ["pending"],
      cancel_requested: ["pending"],
    },
    executing: {
      ...acceptedProviderTransitions("executing", "sign_only"),
      admission_refused: ["executing"],
    },
    // A request that ends while its signature is being recorded still withholds it.
    signed: { observed: ["signed"], signature_withheld: ["signed"] },
    failed: { observed: ["failed"] },
    cancelled: { observed: ["cancelled"] },
    not_sent: {},
    never_accepted: {},
  },
} as const satisfies {
  transfer: ProviderTransitionsFor<"transfer">;
  sign_only: ProviderTransitionsFor<"sign_only">;
};

//@ skip
const UNCOMMITTED_AUTHORIZATION_STATES = [
  "authorized",
  "refused",
  "cancel_requested",
  "cancel_ambiguous",
  "cancel_declined",
  "cancel_retry_requested",
  "cancel_retry_ambiguous",
  "cancel_acknowledged",
] as const satisfies readonly CustodyProposalAuthorizationState[];

/** Legal provider/authority products, including retained pre-acceptance refusal evidence. */
//@ skip
export const CUSTODY_PROPOSAL_VALID_AUTHORIZATION_STATES_BY_PHASE = {
  unsent: ["authorized", "refused"],
  submitting: ["authorized", "refused"],
  absent: ["authorized", "refused"],
  pending: UNCOMMITTED_AUTHORIZATION_STATES,
  executing: UNCOMMITTED_AUTHORIZATION_STATES,
  completed: ["authorized", "committed_after_refusal", "refusal_alerted"],
  signed: UNCOMMITTED_AUTHORIZATION_STATES,
  failed: UNCOMMITTED_AUTHORIZATION_STATES,
  cancelled: UNCOMMITTED_AUTHORIZATION_STATES,
  not_sent: ["authorized", "refused"],
  never_accepted: ["authorized", "refused"],
} as const satisfies Record<
  CustodyProposalProviderPhase,
  readonly CustodyProposalAuthorizationState[]
>;

/** Adding a phase requires classifying its terminal, cancellation and identity rules. */
//@ skip
export const CUSTODY_PROPOSAL_PROVIDER_PHASE_PROPERTIES = {
  unsent: { terminal: false, cancellable: false, identity: "absent" },
  submitting: { terminal: false, cancellable: false, identity: "absent" },
  absent: { terminal: false, cancellable: false, identity: "absent" },
  pending: { terminal: false, cancellable: true, identity: "required" },
  executing: { terminal: false, cancellable: false, identity: "required" },
  completed: { terminal: true, cancellable: false, identity: "required" },
  signed: { terminal: true, cancellable: false, identity: "required" },
  failed: { terminal: true, cancellable: false, identity: "retained" },
  cancelled: { terminal: true, cancellable: false, identity: "retained" },
  not_sent: { terminal: true, cancellable: false, identity: "absent" },
  never_accepted: { terminal: true, cancellable: false, identity: "absent" },
} as const satisfies Record<
  CustodyProposalProviderPhase,
  { terminal: boolean; cancellable: boolean; identity: "absent" | "required" | "retained" }
>;


// ---------------------------------------------------------------------------
// Verified switch functions: the total-function encodings of the tables above.
// Each is an exhaustive match over its literal-union inputs, so the extractor
// lowers them to exhaustive datatype matches the verifier can evaluate.
// ---------------------------------------------------------------------------

/** Whether the kind's provider table has a row for the phase at all. */
function providerRowExists(kind: CustodyProposalKind, phase: CustodyProposalProviderPhase): boolean {
  //@ verify
  if (kind === "transfer") {
    switch (phase) {
      case "unsent":
      case "submitting":
      case "absent":
      case "pending":
      case "executing":
      case "completed":
      case "failed":
      case "cancelled":
      case "not_sent":
      case "never_accepted":
        return true;
      case "signed":
        return false;
    }
  }
  if (kind === "sign_only") {
    switch (phase) {
      case "unsent":
      case "submitting":
      case "absent":
      case "pending":
      case "executing":
      case "signed":
      case "failed":
      case "cancelled":
      case "not_sent":
      case "never_accepted":
        return true;
      // `completed` is transfer's terminal outcome; a sign-only proposal can
      // never store it.
      case "completed":
        return false;
    }
  }
  return false;
}

/** The observations each kind accepts; a kind never observes the other's outcome. */
function isObservedPhaseForKind(
  kind: CustodyProposalKind,
  phase: CustodyProposalObservedPhase
): boolean {
  //@ verify
  if (kind === "transfer") {
    switch (phase) {
      case "pending":
      case "executing":
      case "completed":
      case "failed":
      case "cancelled":
        return true;
      case "signed":
        return false;
    }
  }
  if (kind === "sign_only") {
    switch (phase) {
      case "pending":
      case "executing":
      case "signed":
      case "failed":
      case "cancelled":
        return true;
      case "completed":
        return false;
    }
  }
  return false;
}

/** The observed event's phase is only meaningful for observed events. */
function isObservedEventAllowed(
  kind: CustodyProposalKind,
  event: CustodyProposalEvent
): boolean {
  //@ verify
  switch (event.type) {
    case "observed":
      return isObservedPhaseForKind(kind, event.phase);
    default:
      return true;
  }
}

/** Provider targets of one observed phase; `undefined` when the event is not legal. */
function observedTargets(
  kind: CustodyProposalKind,
  phase: CustodyProposalProviderPhase
): readonly CustodyProposalProviderPhase[] | undefined {
  //@ verify
  switch (phase) {
    case "unsent":
    case "submitting":
    case "absent":
    case "pending":
    case "executing":
      return kind === "transfer"
        ? ["pending", "executing", "completed", "failed", "cancelled"]
        : ["pending", "executing", "signed", "failed", "cancelled"];
    case "completed":
      return ["completed"];
    case "signed":
      return ["signed"];
    case "failed":
      return ["failed"];
    case "cancelled":
      return ["cancelled"];
    case "not_sent":
    case "never_accepted":
      return undefined;
  }
}

/** Provider targets of one observed-absent event; `undefined` when not legal. */
function observedAbsentTargets(
  phase: CustodyProposalProviderPhase
): readonly CustodyProposalProviderPhase[] | undefined {
  //@ verify
  switch (phase) {
    case "unsent":
    case "submitting":
      return ["absent"];
    case "absent":
      return ["absent", "never_accepted"];
    case "pending":
      return ["pending"];
    case "executing":
      return ["executing"];
    case "completed":
    case "signed":
    case "failed":
    case "cancelled":
    case "not_sent":
    case "never_accepted":
      return undefined;
  }
}

/** Provider targets of one submission claim; `undefined` when not legal. */
function submissionClaimedTargets(
  phase: CustodyProposalProviderPhase
): readonly CustodyProposalProviderPhase[] | undefined {
  //@ verify
  switch (phase) {
    case "unsent":
      return ["submitting"];
    case "submitting":
    case "absent":
    case "pending":
    case "executing":
    case "completed":
    case "signed":
    case "failed":
    case "cancelled":
    case "not_sent":
    case "never_accepted":
      return undefined;
  }
}

/** Provider targets of one local submission refusal; `undefined` when not legal. */
function submissionRefusedTargets(
  phase: CustodyProposalProviderPhase
): readonly CustodyProposalProviderPhase[] | undefined {
  //@ verify
  switch (phase) {
    case "unsent":
    case "submitting":
    case "absent":
      return ["not_sent"];
    case "pending":
    case "executing":
    case "completed":
    case "signed":
    case "failed":
    case "cancelled":
    case "not_sent":
    case "never_accepted":
      return undefined;
  }
}

/** Provider targets of one admission refusal; `undefined` when not legal. */
function admissionRefusedTargets(
  kind: CustodyProposalKind,
  phase: CustodyProposalProviderPhase
): readonly CustodyProposalProviderPhase[] | undefined {
  //@ verify
  if (kind === "transfer") {
    switch (phase) {
      case "pending":
        return ["pending"];
      case "unsent":
      case "submitting":
      case "absent":
      case "executing":
      case "completed":
      case "signed":
      case "failed":
      case "cancelled":
      case "not_sent":
      case "never_accepted":
        return undefined;
    }
  }
  if (kind === "sign_only") {
    switch (phase) {
      case "unsent":
        return ["unsent"];
      case "submitting":
        return ["submitting"];
      case "absent":
        return ["absent"];
      case "pending":
        return ["pending"];
      case "executing":
        return ["executing"];
      case "completed":
      case "signed":
      case "failed":
      case "cancelled":
      case "not_sent":
      case "never_accepted":
        return undefined;
    }
  }
  return undefined;
}

/** Provider targets of one signature withholding; `undefined` when not legal. */
function signatureWithheldTargets(
  kind: CustodyProposalKind,
  phase: CustodyProposalProviderPhase
): readonly CustodyProposalProviderPhase[] | undefined {
  //@ verify
  if (kind === "sign_only") {
    switch (phase) {
      case "signed":
        return ["signed"];
      case "unsent":
      case "submitting":
      case "absent":
      case "pending":
      case "executing":
      case "completed":
      case "failed":
      case "cancelled":
      case "not_sent":
      case "never_accepted":
        return undefined;
    }
  }
  return undefined;
}

/** Provider targets of one cancellation claim; `undefined` when not legal. */
function cancelRequestedTargets(
  phase: CustodyProposalProviderPhase
): readonly CustodyProposalProviderPhase[] | undefined {
  //@ verify
  switch (phase) {
    case "pending":
      return ["pending"];
    case "unsent":
    case "submitting":
    case "absent":
    case "executing":
    case "completed":
    case "signed":
    case "failed":
    case "cancelled":
    case "not_sent":
    case "never_accepted":
      return undefined;
  }
}

/** Provider targets of one cancellation result; `undefined` when not legal. */
function cancelResultTargets(
  phase: CustodyProposalProviderPhase
): readonly CustodyProposalProviderPhase[] | undefined {
  //@ verify
  switch (phase) {
    case "pending":
      return ["pending"];
    case "executing":
      return ["executing"];
    case "unsent":
    case "submitting":
    case "absent":
    case "completed":
    case "signed":
    case "failed":
    case "cancelled":
    case "not_sent":
    case "never_accepted":
      return undefined;
  }
}

/** Provider targets of one alert delivery; `undefined` when not legal. */
function alertDeliveredTargets(
  phase: CustodyProposalProviderPhase
): readonly CustodyProposalProviderPhase[] | undefined {
  //@ verify
  switch (phase) {
    case "completed":
      return ["completed"];
    case "unsent":
    case "submitting":
    case "absent":
    case "pending":
    case "executing":
    case "signed":
    case "failed":
    case "cancelled":
    case "not_sent":
    case "never_accepted":
      return undefined;
  }
}

/** Provider targets of one event; `undefined` when the event is not legal for the phase. */
function providerTransitionTargets(
  kind: CustodyProposalKind,
  phase: CustodyProposalProviderPhase,
  event: CustodyProposalEvent
): readonly CustodyProposalProviderPhase[] | undefined {
  //@ verify
  switch (event.type) {
    case "observed":
      return observedTargets(kind, phase);
    case "observed_absent":
      return observedAbsentTargets(phase);
    case "submission_claimed":
      return submissionClaimedTargets(phase);
    case "submission_refused":
      return submissionRefusedTargets(phase);
    case "admission_refused":
      return admissionRefusedTargets(kind, phase);
    case "signature_withheld":
      return signatureWithheldTargets(kind, phase);
    case "cancel_requested":
      return cancelRequestedTargets(phase);
    case "cancel_accepted":
    case "cancel_ambiguous":
    case "cancel_declined":
      return cancelResultTargets(phase);
    case "alert_delivered":
      return alertDeliveredTargets(phase);
  }
}

/** Authorization targets of one event from `authorized`. */
function authorizedTransitions(
  event: CustodyProposalEvent
): readonly CustodyProposalAuthorizationState[] | undefined {
  //@ verify
  switch (event.type) {
    case "submission_claimed":
    case "submission_refused":
    case "observed":
    case "observed_absent":
      return ["authorized"];
    case "admission_refused":
    case "signature_withheld":
      return ["refused"];
    default:
      return undefined;
  }
}

/** Authorization targets of one event from `refused`. */
function refusedTransitions(
  event: CustodyProposalEvent
): readonly CustodyProposalAuthorizationState[] | undefined {
  //@ verify
  switch (event.type) {
    case "observed":
      return ["refused", "committed_after_refusal"];
    case "observed_absent":
    case "admission_refused":
    case "submission_refused":
      return ["refused"];
    case "cancel_requested":
      return ["cancel_requested"];
    default:
      return undefined;
  }
}

/** Authorization targets of one event from `cancel_requested`. */
function cancelRequestedTransitions(
  event: CustodyProposalEvent
): readonly CustodyProposalAuthorizationState[] | undefined {
  //@ verify
  switch (event.type) {
    case "observed":
      return ["cancel_requested", "committed_after_refusal"];
    case "observed_absent":
    case "admission_refused":
    case "cancel_requested":
      return ["cancel_requested"];
    case "cancel_accepted":
      return ["cancel_acknowledged"];
    case "cancel_ambiguous":
      return ["cancel_ambiguous"];
    case "cancel_declined":
      return ["cancel_declined"];
    default:
      return undefined;
  }
}

/** Authorization targets of one event from `cancel_ambiguous`. */
function cancelAmbiguousTransitions(
  event: CustodyProposalEvent
): readonly CustodyProposalAuthorizationState[] | undefined {
  //@ verify
  switch (event.type) {
    case "observed":
      return ["cancel_ambiguous", "committed_after_refusal"];
    case "observed_absent":
    case "admission_refused":
      return ["cancel_ambiguous"];
    case "cancel_requested":
      return ["cancel_requested"];
    case "cancel_accepted":
      return ["cancel_acknowledged"];
    case "cancel_ambiguous":
      return ["cancel_ambiguous"];
    case "cancel_declined":
      return ["cancel_declined"];
    default:
      return undefined;
  }
}

/** Authorization targets of one event from `cancel_declined`. */
function cancelDeclinedTransitions(
  event: CustodyProposalEvent
): readonly CustodyProposalAuthorizationState[] | undefined {
  //@ verify
  switch (event.type) {
    case "observed":
      return ["cancel_declined", "committed_after_refusal"];
    case "observed_absent":
    case "admission_refused":
      return ["cancel_declined"];
    case "cancel_requested":
      return ["cancel_retry_requested"];
    case "cancel_declined":
      return ["cancel_declined"];
    default:
      return undefined;
  }
}

/** Authorization targets of one event from `cancel_retry_requested`. */
function cancelRetryRequestedTransitions(
  event: CustodyProposalEvent
): readonly CustodyProposalAuthorizationState[] | undefined {
  //@ verify
  switch (event.type) {
    case "observed":
      return ["cancel_retry_requested", "committed_after_refusal"];
    case "observed_absent":
    case "admission_refused":
    case "cancel_requested":
      return ["cancel_retry_requested"];
    case "cancel_accepted":
      return ["cancel_acknowledged"];
    case "cancel_ambiguous":
      return ["cancel_retry_ambiguous"];
    case "cancel_declined":
      return ["cancel_declined"];
    default:
      return undefined;
  }
}

/** Authorization targets of one event from `cancel_retry_ambiguous`. */
function cancelRetryAmbiguousTransitions(
  event: CustodyProposalEvent
): readonly CustodyProposalAuthorizationState[] | undefined {
  //@ verify
  switch (event.type) {
    case "observed":
      return ["cancel_retry_ambiguous", "committed_after_refusal"];
    case "observed_absent":
    case "admission_refused":
      return ["cancel_retry_ambiguous"];
    case "cancel_requested":
      return ["cancel_retry_requested"];
    case "cancel_accepted":
      return ["cancel_acknowledged"];
    case "cancel_ambiguous":
      return ["cancel_retry_ambiguous"];
    case "cancel_declined":
      return ["cancel_declined"];
    default:
      return undefined;
  }
}

/** Authorization targets of one event from `cancel_acknowledged`. */
function cancelAcknowledgedTransitions(
  event: CustodyProposalEvent
): readonly CustodyProposalAuthorizationState[] | undefined {
  //@ verify
  switch (event.type) {
    case "observed":
      return ["cancel_acknowledged", "committed_after_refusal"];
    case "observed_absent":
    case "admission_refused":
      return ["cancel_acknowledged"];
    case "cancel_accepted":
      return ["cancel_acknowledged"];
    default:
      return undefined;
  }
}

/** Authorization targets of one event from `committed_after_refusal`. */
function committedAfterRefusalTransitions(
  event: CustodyProposalEvent
): readonly CustodyProposalAuthorizationState[] | undefined {
  //@ verify
  switch (event.type) {
    case "observed":
      return ["committed_after_refusal"];
    case "alert_delivered":
      return ["refusal_alerted"];
    default:
      return undefined;
  }
}

/** Authorization targets of one event from `refusal_alerted`. */
function refusalAlertedTransitions(
  event: CustodyProposalEvent
): readonly CustodyProposalAuthorizationState[] | undefined {
  //@ verify
  switch (event.type) {
    case "observed":
    case "alert_delivered":
      return ["refusal_alerted"];
    default:
      return undefined;
  }
}

/** Authorization targets of one event; `undefined` when the event is not legal for the state. */
function authorizationTransitionTargets(
  auth: CustodyProposalAuthorizationState,
  event: CustodyProposalEvent
): readonly CustodyProposalAuthorizationState[] | undefined {
  //@ verify
  switch (auth) {
    case "authorized":
      return authorizedTransitions(event);
    case "refused":
      return refusedTransitions(event);
    case "cancel_requested":
      return cancelRequestedTransitions(event);
    case "cancel_ambiguous":
      return cancelAmbiguousTransitions(event);
    case "cancel_declined":
      return cancelDeclinedTransitions(event);
    case "cancel_retry_requested":
      return cancelRetryRequestedTransitions(event);
    case "cancel_retry_ambiguous":
      return cancelRetryAmbiguousTransitions(event);
    case "cancel_acknowledged":
      return cancelAcknowledgedTransitions(event);
    case "committed_after_refusal":
      return committedAfterRefusalTransitions(event);
    case "refusal_alerted":
      return refusalAlertedTransitions(event);
  }
}

/** Legal provider/authorization products, including retained refusal evidence. */
function validAuthorizationProduct(
  phase: CustodyProposalProviderPhase,
  auth: CustodyProposalAuthorizationState
): boolean {
  //@ verify
  switch (phase) {
    case "unsent":
    case "submitting":
    case "absent":
    case "not_sent":
    case "never_accepted":
      return auth === "authorized" || auth === "refused";
    case "pending":
    case "executing":
    case "signed":
    case "failed":
    case "cancelled":
      return (
        auth === "authorized" ||
        auth === "refused" ||
        auth === "cancel_requested" ||
        auth === "cancel_ambiguous" ||
        auth === "cancel_declined" ||
        auth === "cancel_retry_requested" ||
        auth === "cancel_retry_ambiguous" ||
        auth === "cancel_acknowledged"
      );
    case "completed":
      return auth === "authorized" || auth === "committed_after_refusal" || auth === "refusal_alerted";
  }
}

/** How the phase treats the provider transaction identity. */
export function phaseIdentity(
  phase: CustodyProposalProviderPhase
): "absent" | "required" | "retained" {
  //@ verify
  switch (phase) {
    case "unsent":
    case "submitting":
    case "absent":
    case "not_sent":
    case "never_accepted":
      return "absent";
    case "pending":
    case "executing":
    case "completed":
    case "signed":
      return "required";
    case "failed":
    case "cancelled":
      return "retained";
  }
}

/**
 * The observed phases are a subset of the provider phases; the reducer's
 * accepted `observed` transitions project the event's phase into the state's
 * phase datatype. Verified so the projection is total and the case analysis
 * is available to the agreement proof.
 */
function asProviderPhase(phase: CustodyProposalObservedPhase): CustodyProposalProviderPhase {
  //@ verify
  switch (phase) {
    case "pending":
      return "pending";
    case "executing":
      return "executing";
    case "completed":
      return "completed";
    case "signed":
      return "signed";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
  }
}

/** Reports whether further observations cannot change the provider outcome. */
export function isTerminalCustodyProposalPhase(phase: CustodyProposalProviderPhase): boolean {
  //@ verify
  //@ ensures \result == (phase === "completed") || (phase === "signed") || (phase === "failed") || (phase === "cancelled") || (phase === "not_sent") || (phase === "never_accepted")
  switch (phase) {
    case "completed":
    case "signed":
    case "failed":
    case "cancelled":
    case "not_sent":
    case "never_accepted":
      return true;
    case "unsent":
    case "submitting":
    case "absent":
    case "pending":
    case "executing":
      return false;
  }
}

/** Reports whether a proposal records an authenticated missing-provider observation. */
export function isMissingCustodyProposalPhase(
  phase: CustodyProposalProviderPhase
): phase is (typeof CUSTODY_PROPOSAL_MISSING_PHASES)[number] {
  //@ verify
  //@ ensures \result == (phase === "absent") || (phase === "never_accepted")
  switch (phase) {
    case "absent":
    case "never_accepted":
      return true;
    case "unsent":
    case "submitting":
    case "pending":
    case "executing":
    case "completed":
    case "signed":
    case "failed":
    case "cancelled":
    case "not_sent":
      return false;
  }
}

/** Reports whether an adapter explicitly proved cancellation is still possible. */
export function isCancellableCustodyProposalPhase(phase: CustodyProposalProviderPhase): boolean {
  //@ verify
  //@ ensures \result == (phase === "pending")
  switch (phase) {
    case "pending":
      return true;
    case "unsent":
    case "submitting":
    case "absent":
    case "executing":
    case "completed":
    case "signed":
    case "failed":
    case "cancelled":
    case "not_sent":
    case "never_accepted":
      return false;
  }
}

/** Authorization states that can stage a cancellation (immediately or after cooldown). */
function isCancellationReadyAuthorizationState(auth: CustodyProposalAuthorizationState): boolean {
  //@ verify
  switch (auth) {
    case "refused":
    case "cancel_requested":
    case "cancel_ambiguous":
    case "cancel_declined":
    case "cancel_retry_requested":
    case "cancel_retry_ambiguous":
      return true;
    case "authorized":
    case "cancel_acknowledged":
    case "committed_after_refusal":
    case "refusal_alerted":
      return false;
  }
}

/** A late definitive result is still valid for the same unresolved attempt. */
export function isCustodyProposalCancellationInFlight(state: CustodyProposalState): boolean {
  //@ verify
  switch (state.authorizationState) {
    case "cancel_requested":
    case "cancel_ambiguous":
    case "cancel_retry_requested":
    case "cancel_retry_ambiguous":
      return true;
    case "authorized":
    case "refused":
    case "cancel_declined":
    case "cancel_acknowledged":
    case "committed_after_refusal":
    case "refusal_alerted":
      return false;
  }
}

/** The per-authorization-state progress clauses of {@link stateInvariantViolation}. */
function authorizationProgressViolation(
  auth: CustodyProposalAuthorizationState,
  cancelAttempt: number,
  cancelDeclinedAt: string | null,
  cancelAcknowledgedAt: string | null
): string | undefined {
  //@ verify
  switch (auth) {
    case "authorized":
    case "refused":
      // Legacy acknowledgments record provider evidence without creating authority refusal.
      return undefined;
    case "cancel_requested":
    case "cancel_ambiguous":
      return cancelAttempt === 0 || cancelDeclinedAt !== null
        ? "Initial cancellation progress cannot contain a previous decline"
        : undefined;
    case "cancel_declined":
    case "cancel_retry_requested":
    case "cancel_retry_ambiguous":
      return cancelAttempt === 0 || cancelDeclinedAt === null
        ? "Declined progress must retain its first definitive decline"
        : undefined;
    case "cancel_acknowledged":
      return cancelAcknowledgedAt === null
        ? "Acknowledged progress needs its acknowledgment time"
        : undefined;
    case "committed_after_refusal":
    case "refusal_alerted":
      return undefined;
  }
}

/**
 * The complete durable-state invariant, enforced by the zod schema in
 * `./custody-proposals` on every read and by
 * {@link evaluateCustodyProposalTransition} on every write. Returns a
 * violation reason, or undefined when the state is a legal persisted state.
 */
export function stateInvariantViolation(state: CustodyProposalState): string | undefined {
  //@ verify
  if (!validAuthorizationProduct(state.providerPhase, state.authorizationState))
    return "Invalid provider/authorization state";
  if ((state.authorizationState === "authorized") !== (state.refusal === null))
    return "Refusal data must match the authorization state";
  if ((state.authorizationState === "refusal_alerted") !== (state.alertedAt !== null))
    return "Alert data must match the authorization state";
  if ((state.cancelAttempt === 0) !== (state.cancelRequestedAt === null))
    return "Cancellation attempts need their recorded request time";
  if (state.cancelDeclinedAt !== null && state.cancelAttempt === 0)
    return "A decline requires a cancellation attempt";
  if (state.cancelAcknowledgedAt !== null && state.cancelAttempt === 0)
    return "An acknowledgment requires a cancellation attempt";
  const progressViolation = authorizationProgressViolation(
    state.authorizationState,
    state.cancelAttempt,
    state.cancelDeclinedAt,
    state.cancelAcknowledgedAt
  );
  if (progressViolation !== undefined) return progressViolation;
  if (state.providerPhase === "absent" && state.firstMissingAt === null)
    return "An absent proposal needs its first missing observation time";
  if (phaseIdentity(state.providerPhase) === "required" && state.providerTransactionId === null)
    return "An accepted proposal needs its provider transaction identity";
  if (phaseIdentity(state.providerPhase) === "absent" && state.providerTransactionId !== null)
    return "An unaccepted proposal cannot hold an accepted transaction identity";
  return undefined;
}

/**
 * The first cancellation is immediate; later claims retain the five-minute cooldown. On a state
 * satisfying the persisted-state invariant, a true result also bounds the attempt counter:
 * `cancelAttempt + 1 <= CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT`, so a staged claim cannot overflow
 * the PostgreSQL INTEGER column.
 */
export function canRequestCustodyProposalCancellation(
  state: CustodyProposalState,
  at: string
): state is CustodyProposalState & {
  authorizationState: CustodyProposalCancellationReadyAuthorizationState;
} {
  //@ verify
  //@ requires stateInvariantViolation(state) === undefined
  //@ ensures \result ==> state.cancelAttempt < CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT
  //@ ensures \result ==> state.cancelAttempt + 1 <= CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT
  if (
    !isCancellableCustodyProposalPhase(state.providerPhase) ||
    state.cancelAttempt >= CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT
  )
    return false;
  if (!isCancellationReadyAuthorizationState(state.authorizationState)) return false;
  if (state.authorizationState === "refused" && state.cancelAttempt === 0) return true;
  // Unreachable on a state satisfying the persisted-state invariant: the
  // invariant pairs a zero attempt counter with a null request time, and the
  // remaining cancellation-ready states always hold a nonzero counter.
  // Fail closed (the retry cooldown is not known to have elapsed) instead of
  // throwing, so this function stays a total verified function.
  if (state.cancelRequestedAt === null) return false;
  return (
    parseTimestamp(at) - parseTimestamp(state.cancelRequestedAt) >=
    CUSTODY_PROPOSAL_CANCELLATION_RETRY_INTERVAL_MS
  );
}

/** Alert delivery changes the state; its timestamp records only when delivery happened. */
export function hasUnalertedCustodyProposalRefusal(state: CustodyProposalState): boolean {
  //@ verify
  //@ ensures \result == (state.authorizationState === "committed_after_refusal")
  return state.authorizationState === "committed_after_refusal";
}

function rejectedDecision(reason: string): CustodyProposalDecision {
  //@ verify
  return { next: null, rejected: reason, effects: [] };
}

/**
 * The schema-valid state shapes outside the reducer's reachable fragment: a
 * definitive decline retained outside the cancellation progress that can
 * carry it — under `authorized` (whose attempt counter never advances: only
 * cancellation-ready authority stages a claim, and no transition returns to
 * `authorized`) or under `refused` (entered only from `authorized`, which
 * cannot hold a decline). No event sequence produces either shape, but the
 * persisted-state invariant alone admits them, and on them one accepted
 * transition each violates the invariant: from refused with a decline,
 * `cancel_requested` persists a state the schema rejects on the next read;
 * from authorized with a decline, `admission_refused` persists the refused
 * shape above. Documented as a finding in
 * `packages/sdp-types/custody-proposal-verification.md`; the verified
 * theorems require this predicate to be false, which is exactly the
 * reducer's reachable fragment, and the exhaustive sweep in
 * `custody-proposal-tables.test.ts` confirms no event sequence reaches the
 * shapes from the reducer's initial state.
 */
export function orphanedDeclineEvidence(state: CustodyProposalState): boolean {
  //@ verify
  return (
    (state.authorizationState === "authorized" || state.authorizationState === "refused") &&
    state.cancelDeclinedAt !== null
  );
}

/**
 * The persisted-state invariant restricted to the reducer's reachable
 * fragment: the conjunction the transition table actually preserves. This
 * folds in the zod schema's field-level bounds on `cancelAttempt`
 * (`z.number().int().min(0).max(CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT)`),
 * which the pure {@link stateInvariantViolation} mirror does not restate
 * because the schema enforces them per field: a negative attempt counter
 * satisfies every clause above, yet its staged claim would advance the
 * counter to a state the progress clauses reject. The bounds hold of the
 * initial state, every persisted state the schema accepts, and — per the
 * gate's postcondition — every accepted result, so they are inductive over
 * event sequences. {@link evaluateCustodyProposalTransition} requires this
 * predicate of its input state and guarantees it of every accepted result.
 */
export function reducerInductiveState(state: CustodyProposalState): boolean {
  //@ verify
  return (
    stateInvariantViolation(state) === undefined &&
    !orphanedDeclineEvidence(state) &&
    state.cancelAttempt >= 0 &&
    state.cancelAttempt <= CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT
  );
}

/** Whether an accepted decision's next phase is one of the event's provider targets. */
function providerTargetsInclude(
  kind: CustodyProposalKind,
  phase: CustodyProposalProviderPhase,
  event: CustodyProposalEvent,
  nextPhase: CustodyProposalProviderPhase
): boolean {
  //@ verify
  const targets = providerTransitionTargets(kind, phase, event);
  if (targets === undefined) return false;
  if (targets.length > 0 && targets[0] === nextPhase) return true;
  if (targets.length > 1 && targets[1] === nextPhase) return true;
  if (targets.length > 2 && targets[2] === nextPhase) return true;
  if (targets.length > 3 && targets[3] === nextPhase) return true;
  if (targets.length > 4 && targets[4] === nextPhase) return true;
  return false;
}

/** Whether an accepted decision's next authorization is one of the event's targets. */
function authorizationTargetsInclude(
  auth: CustodyProposalAuthorizationState,
  event: CustodyProposalEvent,
  nextAuth: CustodyProposalAuthorizationState
): boolean {
  //@ verify
  const targets = authorizationTransitionTargets(auth, event);
  if (targets === undefined) return false;
  if (targets.length > 0 && targets[0] === nextAuth) return true;
  if (targets.length > 1 && targets[1] === nextAuth) return true;
  if (targets.length > 2 && targets[2] === nextAuth) return true;
  if (targets.length > 3 && targets[3] === nextAuth) return true;
  if (targets.length > 4 && targets[4] === nextAuth) return true;
  return false;
}

/**
 * The runtime assertion's condition, as a verified predicate: a rejected
 * decision names a reason, and an accepted decision's next phase and
 * authorization state lie in the transition-table targets of the event that
 * produced them. This is the postcondition of the verified reducer, so the
 * assertion in {@link transitionCustodyProposal} cannot fire for any state
 * satisfying {@link reducerInductiveState}.
 */
function decisionAgreesWithTables(
  kind: CustodyProposalKind,
  state: CustodyProposalState,
  event: CustodyProposalEvent,
  decision: CustodyProposalDecision
): boolean {
  //@ verify
  if (decision.next === null) return decision.rejected !== "";
  return (
    providerTargetsInclude(kind, state.providerPhase, event, decision.next.providerPhase) &&
    authorizationTargetsInclude(state.authorizationState, event, decision.next.authorizationState)
  );
}

/** The invariant postcondition, phrased on the whole decision for the specs. */
export function nextIsReducerInductive(decision: CustodyProposalDecision): boolean {
  //@ verify
  if (decision.next === null) return true;
  return reducerInductiveState(decision.next);
}

/** The observed family of {@link reduceCustodyProposalDecision}. */
function observedDecision(
  // Named for the verifier's spec rows, which quantify over the proposal kind.
  // biome-ignore lint/correctness/noUnusedFunctionParameters: spec-only parameter
  kind: CustodyProposalKind,
  state: CustodyProposalState,
  event: CustodyProposalEvent
): CustodyProposalDecision {
  //@ verify
  //@ requires reducerInductiveState(state)
  //@ requires providerTransitionTargets(kind, state.providerPhase, event) !== undefined
  //@ requires authorizationTransitionTargets(state.authorizationState, event) !== undefined
  //@ requires isObservedEventAllowed(kind, event)
  //@ ensures decisionAgreesWithTables(kind, state, event, \result)
  //@ ensures \result.next === null ==> \result.rejected !== ""
  //@ ensures nextIsReducerInductive(\result)
  // Unreachable: the reducer dispatches only observed events here.
  switch (event.type) {
    // The inner match covers every observed phase; the "fallthrough" is the
    // exhaustiveness the verifier proves and the tables pin.
    // biome-ignore lint/suspicious/noFallthroughSwitchClause: union-exhaustive inner match
    case "observed": {
      const observedPhase = event.phase;
      if (
        state.providerTransactionId !== null &&
        state.providerTransactionId !== event.providerTransactionId
      ) {
        return rejectedDecision("Provider transaction identity changed");
      }
      if (isTerminalCustodyProposalPhase(state.providerPhase)) {
        return state.providerPhase === asProviderPhase(observedPhase)
          ? { next: state, rejected: "", effects: [] }
          : rejectedDecision("Terminal provider outcomes cannot change");
      }
      const next: CustodyProposalState = {
        ...state,
        providerPhase: asProviderPhase(observedPhase),
        providerTransactionId: event.providerTransactionId,
        providerStatus: event.providerStatus,
        providerSubStatus: event.providerSubStatus,
        firstMissingAt: null,
        // A completed payment commits the proposal even for a principal whose
        // authority was refused; every other observation leaves authority alone.
        authorizationState:
          observedPhase === "completed" && state.authorizationState !== "authorized"
            ? "committed_after_refusal"
            : state.authorizationState,
      };
      switch (observedPhase) {
        case "signed":
          return { next, rejected: "", effects: [] };
        case "pending":
        case "executing":
          return {
            next,
            rejected: "",
            effects: [{ type: "payment_status", status: "processing" }],
          };
        case "completed":
          return {
            next,
            rejected: "",
            effects: [
              { type: "payment_status", status: "confirmed" },
              { type: "close_audit_intent", outcome: "success" },
            ],
          };
        case "failed":
        case "cancelled":
          return {
            next,
            rejected: "",
            effects: [
              { type: "payment_status", status: "failed" },
              { type: "close_audit_intent", outcome: "failure" },
            ],
          };
      }
    }
    default:
      return rejectedDecision("The event is not allowed from this proposal state");
  }
}

/** The cancellation family of {@link reduceCustodyProposalDecision}. */
function cancellationDecision(
  // Named for the verifier's spec rows, which quantify over the proposal kind.
  // biome-ignore lint/correctness/noUnusedFunctionParameters: spec-only parameter
  kind: CustodyProposalKind,
  state: CustodyProposalState,
  event: CustodyProposalEvent
): CustodyProposalDecision {
  //@ verify
  //@ requires reducerInductiveState(state)
  //@ requires providerTransitionTargets(kind, state.providerPhase, event) !== undefined
  //@ requires authorizationTransitionTargets(state.authorizationState, event) !== undefined
  //@ ensures decisionAgreesWithTables(kind, state, event, \result)
  //@ ensures \result.next === null ==> \result.rejected !== ""
  //@ ensures nextIsReducerInductive(\result)
  // Unreachable: the reducer dispatches only cancellation events here.
  switch (event.type) {
    case "cancel_requested": {
      if (!canRequestCustodyProposalCancellation(state, event.at))
        return rejectedDecision(
          "Cancellation requires a pending refusal and an elapsed retry cooldown"
        );
      const targets = authorizationTransitionTargets(state.authorizationState, event);
      if (targets === undefined || targets.length === 0)
        return rejectedDecision("The event is not allowed from this proposal state");
      const authorizationState = targets[0];
      return {
        next: {
          ...state,
          authorizationState,
          cancelAttempt: state.cancelAttempt + 1,
          cancelRequestedAt: event.at,
        },
        rejected: "",
        effects:
          state.authorizationState === "refused"
            ? [{ type: "audit", event: "proposal_cancellation_requested" }]
            : [],
      };
    }
    case "cancel_accepted":
      if (state.authorizationState === "cancel_acknowledged")
        return { next: state, rejected: "", effects: [] };
      return {
        next: {
          ...state,
          authorizationState: "cancel_acknowledged",
          cancelAcknowledgedAt: event.at,
        },
        rejected: "",
        effects: [{ type: "audit", event: "proposal_cancellation_accepted" }],
      };
    // The inner match covers every authorization state; the "fallthrough" is
    // the exhaustiveness the verifier proves and the tables pin.
    // biome-ignore lint/suspicious/noFallthroughSwitchClause: union-exhaustive inner match
    case "cancel_ambiguous": {
      const auth = state.authorizationState;
      switch (auth) {
        case "cancel_requested":
          return {
            next: { ...state, authorizationState: "cancel_ambiguous" },
            rejected: "",
            effects: [],
          };
        case "cancel_retry_requested":
          return {
            next: { ...state, authorizationState: "cancel_retry_ambiguous" },
            rejected: "",
            effects: [],
          };
        case "cancel_ambiguous":
        case "cancel_retry_ambiguous":
          return { next: state, rejected: "", effects: [] };
        case "authorized":
        case "refused":
        case "cancel_declined":
        case "cancel_acknowledged":
        case "committed_after_refusal":
        case "refusal_alerted":
          return rejectedDecision("Cancellation must be staged before an ambiguous result");
      }
    }
    // The inner match covers every authorization state; the "fallthrough" is
    // the exhaustiveness the verifier proves and the tables pin.
    // biome-ignore lint/suspicious/noFallthroughSwitchClause: union-exhaustive inner match
    case "cancel_declined": {
      const auth = state.authorizationState;
      switch (auth) {
        case "cancel_requested":
        case "cancel_ambiguous":
          return {
            next: { ...state, authorizationState: "cancel_declined", cancelDeclinedAt: event.at },
            rejected: "",
            effects: [{ type: "audit", event: "proposal_cancellation_declined" }],
          };
        case "cancel_retry_requested":
        case "cancel_retry_ambiguous":
          return {
            next: { ...state, authorizationState: "cancel_declined" },
            rejected: "",
            effects: [],
          };
        case "cancel_declined":
          return { next: state, rejected: "", effects: [] };
        case "authorized":
        case "refused":
        case "cancel_acknowledged":
        case "committed_after_refusal":
        case "refusal_alerted":
          return rejectedDecision("Cancellation must be staged before a decline");
      }
    }
    default:
      return rejectedDecision("Unknown cancellation event");
  }
}

/**
 * Determines the only legal state change for a normalized event: the
 * reducer's decision (next state, rejection reason, effects) without the
 * public union wrapper. Callers persist state, payment projections and audit
 * effects in the same versioned transaction. Provider requests and alert
 * delivery run only after that transaction commits.
 *
 * The verified core: on a state satisfying {@link reducerInductiveState},
 * with the event legal for the state per the transition tables, every
 * accepted decision produces a next state that satisfies it again and whose
 * phase/authorization agree with the tables.
 */
function reduceCustodyProposalDecision(
  kind: CustodyProposalKind,
  state: CustodyProposalState,
  event: CustodyProposalEvent
): CustodyProposalDecision {
  //@ verify
  //@ requires reducerInductiveState(state)
  //@ requires providerTransitionTargets(kind, state.providerPhase, event) !== undefined
  //@ requires authorizationTransitionTargets(state.authorizationState, event) !== undefined
  //@ requires isObservedEventAllowed(kind, event)
  //@ ensures decisionAgreesWithTables(kind, state, event, \result)
  //@ ensures \result.next === null ==> \result.rejected !== ""
  //@ ensures nextIsReducerInductive(\result)
  switch (event.type) {
    case "submission_claimed":
      return {
        next: { ...state, providerPhase: "submitting", submissionStartedAt: event.at },
        rejected: "",
        effects: [],
      };
    case "submission_refused":
      return {
        next: { ...state, providerPhase: "not_sent" },
        rejected: "",
        effects: [
          { type: "payment_status", status: "failed" },
          { type: "close_audit_intent", outcome: "failure" },
        ],
      };
    case "observed":
      return observedDecision(kind, state, event);
    case "observed_absent": {
      if (phaseIdentity(state.providerPhase) !== "absent")
        return { next: state, rejected: "", effects: [] };
      const firstMissingAt = state.providerPhase === "absent" ? state.firstMissingAt : event.at;
      // Unreachable on a state satisfying the persisted-state invariant (an
      // absent phase always carries its first observation time) and for every
      // other absent-identity phase (`event.at` is a timestamp). Fail closed
      // so the reducer stays a total verified function.
      if (firstMissingAt === null)
        return rejectedDecision("Absent proposal has no first observation");
      const expired =
        state.providerPhase === "absent" &&
        parseTimestamp(event.at) - parseTimestamp(firstMissingAt) >=
          CUSTODY_PROPOSAL_ABSENCE_HORIZON_MS;
      return {
        next: {
          ...state,
          providerPhase: expired ? "never_accepted" : "absent",
          firstMissingAt,
        },
        rejected: "",
        effects: expired
          ? [
              { type: "payment_status", status: "failed" },
              { type: "close_audit_intent", outcome: "failure" },
            ]
          : [],
      };
    }
    case "admission_refused":
      if (state.authorizationState !== "authorized") return { next: state, rejected: "", effects: [] };
      return {
        next: {
          ...state,
          authorizationState: "refused",
          refusal: { at: event.at, reason: event.reason, message: event.message },
        },
        rejected: "",
        effects: [{ type: "audit", event: "proposal_refused" }],
      };
    case "signature_withheld":
      return {
        next: {
          ...state,
          authorizationState: "refused",
          refusal: {
            at: event.at,
            reason: "request_ended",
            message: "The signing request ended before its signature was returned",
          },
        },
        rejected: "",
        effects: [{ type: "audit", event: "proposal_refused" }],
      };
    case "cancel_requested":
    case "cancel_accepted":
    case "cancel_declined":
    case "cancel_ambiguous":
      return cancellationDecision(kind, state, event);
    case "alert_delivered":
      if (state.authorizationState === "refusal_alerted")
        return { next: state, rejected: "", effects: [] };
      return {
        next: { ...state, authorizationState: "refusal_alerted", alertedAt: event.at },
        rejected: "",
        effects: [{ type: "audit", event: "proposal_refusal_alerted" }],
      };
  }
}

/**
 * Enforces the complete state tables before reducing an event. This is the
 * verified core of {@link transitionCustodyProposal}: on a state that
 * satisfies {@link reducerInductiveState}, every accepted decision produces a
 * next state that satisfies it again and agrees with the tables
 * ({@link decisionAgreesWithTables}) — the exact condition under which the
 * runtime assertion in {@link transitionCustodyProposal} cannot fire.
 */
function evaluateCustodyProposalTransition(
  kind: CustodyProposalKind,
  state: CustodyProposalState,
  event: CustodyProposalEvent
): CustodyProposalDecision {
  //@ verify
  //@ requires reducerInductiveState(state)
  //@ ensures decisionAgreesWithTables(kind, state, event, \result)
  //@ ensures \result.next === null ==> \result.rejected !== ""
  //@ ensures nextIsReducerInductive(\result)
  // Each kind owns one terminal provider outcome; the other kind's cannot be stored.
  if (!providerRowExists(kind, state.providerPhase))
    return rejectedDecision("The stored outcome does not belong to this proposal kind");
  // Checked before the reducer: a foreign outcome is a caller error, not a table violation.
  if (!isObservedEventAllowed(kind, event))
    return rejectedDecision("The provider outcome does not belong to this proposal kind");
  const providerTargets = providerTransitionTargets(kind, state.providerPhase, event);
  const authorizationTargets = authorizationTransitionTargets(state.authorizationState, event);
  if (providerTargets === undefined || authorizationTargets === undefined)
    return rejectedDecision("The event is not allowed from this proposal state");
  return reduceCustodyProposalDecision(kind, state, event);
}

/**
 * Determines the only legal state change for a normalized event. Callers persist
 * state, payment projections and audit effects in the same versioned transaction.
 * Provider requests and alert delivery run only after that transaction commits.
 *
 * Outside the verified model: the transition-table assertion is a runtime
 * backstop. The verifier proves {@link decisionAgreesWithTables} for every
 * accepted decision on a state satisfying {@link reducerInductiveState} — the
 * states the persistence layer hands over — so the assertion cannot fire
 * there; it remains as defense in depth for callers that bypass the schema.
 */
export function transitionCustodyProposal(
  kind: CustodyProposalKind,
  state: CustodyProposalState,
  event: CustodyProposalEvent
): CustodyProposalTransition {
  const decision = evaluateCustodyProposalTransition(kind, state, event);
  if (decision.next !== null && !decisionAgreesWithTables(kind, state, event, decision))
    throw new Error("The custody proposal reducer violated its transition table");
  if (decision.next === null) return { rejected: decision.rejected };
  return kind === "sign_only"
    ? {
        next: decision.next,
        // Sign-only never owns a payment or its audit intent. Operator requests retain
        // the existing route-level cancellation audit; the proposal records its refusal.
        effects: [],
      }
    : { next: decision.next, effects: decision.effects };
}

/** Eligibility comes from durable stages, never provider status text. */
export function canCancelCustodySigningProposal(state: CustodyProposalState): boolean {
  //@ verify
  return (
    !isTerminalCustodyProposalPhase(state.providerPhase) &&
    state.authorizationState === "authorized" &&
    (phaseIdentity(state.providerPhase) === "absent" ||
      isCancellableCustodyProposalPhase(state.providerPhase))
  );
}

/** A transfer can be stopped while its submission is in flight or awaiting execution. */
export function canCancelCustodyTransferProposal(state: CustodyProposalState): boolean {
  //@ verify
  return (
    state.providerPhase === "submitting" || isCancellableCustodyProposalPhase(state.providerPhase)
  );
}

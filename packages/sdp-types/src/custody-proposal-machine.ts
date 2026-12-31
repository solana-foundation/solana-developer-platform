/**
 * The custody-proposal state machine, isolated as pure logic for formal
 * verification (LemmaScript/Dafny, see docs/verification/custody-proposal-machine.md).
 *
 * This module is behavior-preserving code moved from `./custody-proposals.ts`:
 * the exported tables stay there (their literal types are public API), while
 * the machine reads them through the `model*` accessors below, which hold the
 * same rows as literal switches. A test pins every accessor to its table.
 *
 * The verified invariant: every state reached from
 * {@link createCustodyProposalState} by accepted transitions satisfies
 * {@link stateInvariantViolation} with `undefined` — the check the durable
 * state schema re-runs (fail-closed) on every read, so a proposal the reducer
 * advances can always be parsed back.
 */

/** A proposal's kind: moving funds, or requesting a signature only. */
export type CustodyProposalKind = "transfer" | "sign_only";

/** A provider's progress in the custody proposal lifecycle. */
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

/** SDP's durable authority and cancellation decision for a proposal. */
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
export type CustodyProposalCancellationReadyAuthorizationState =
  | "refused"
  | "cancel_requested"
  | "cancel_ambiguous"
  | "cancel_declined"
  | "cancel_retry_requested"
  | "cancel_retry_ambiguous";

/** Normalized provider observations accepted by the transition function. */
export type CustodyProposalObservedPhase =
  | "pending"
  | "executing"
  | "completed"
  | "signed"
  | "failed"
  | "cancelled";

/** PostgreSQL INTEGER bound; cancellation claims reject before overflowing it. */
export const CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT = 2_147_483_647;

/** Absence is conclusive only after repeated reads and without an accepted provider ID. */
export const CUSTODY_PROPOSAL_ABSENCE_HORIZON_MS = 24 * 60 * 60 * 1000;

/** Declined or ambiguous cancellations retry at most once per five minutes. */
export const CUSTODY_PROPOSAL_CANCELLATION_RETRY_INTERVAL_MS = 5 * 60 * 1000;

/** The first refusal is retained even if the principal later regains access. */
export interface CustodyProposalRefusal {
  at: string;
  reason: string;
  message: string;
}

/** Provider-neutral durable state, parsed before use by repositories. */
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
export interface CustodyProposalObservedEvent {
  type: "observed";
  at: string;
  phase: CustodyProposalObservedPhase;
  providerTransactionId: string;
  providerStatus: string;
  providerSubStatus: string | null;
}

/** The four provider-side cancellation results the reducer consumes. */
export type CustodyProposalCancellationEvent =
  | { type: "cancel_requested"; at: string }
  | { type: "cancel_accepted"; at: string }
  | { type: "cancel_ambiguous"; at: string }
  | { type: "cancel_declined"; at: string };

/** Events contain facts; the reducer alone determines their legal consequences. */
export type CustodyProposalEvent =
  | { type: "submission_claimed"; at: string }
  | { type: "submission_refused"; at: string; error: string }
  | CustodyProposalObservedEvent
  | { type: "observed_absent"; at: string }
  | { type: "admission_refused"; at: string; reason: string; message: string }
  | { type: "signature_withheld"; at: string }
  | CustodyProposalCancellationEvent
  | { type: "alert_delivered"; at: string };

/** System audit outcomes emitted by one successful proposal transition. */
export type CustodyProposalAuditEvent =
  | "proposal_refused"
  | "proposal_cancellation_requested"
  | "proposal_cancellation_accepted"
  | "proposal_cancellation_declined"
  | "proposal_refusal_alerted";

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
 * One guarded step's result: the machine's own outcome vocabulary, mapped back
 * to {@link CustodyProposalTransition} (including its throws) by
 * {@link transitionCustodyProposal}. `table_violation` replaces the reducer's
 * transition-table assertion; `absent_observation_missing` and
 * `cancel_attempt_unstamped` replace its two defensive throws.
 */
export type CustodyProposalStepResult =
  | {
      outcome: "stepped";
      next: CustodyProposalState;
      effects: readonly CustodyProposalEffect[];
    }
  | { outcome: "rejected"; reason: string }
  | { outcome: "table_violation" }
  | { outcome: "absent_observation_missing" }
  | { outcome: "cancel_attempt_unstamped" };

/** Starts an unclaimed proposal without assuming a provider accepted anything. */
//@ verify
//@ ensures stateInvariantViolation(\result) === undefined
//@ ensures stateSatisfiesReachabilityHypothesis(\result)
export function createCustodyProposalState(): CustodyProposalState {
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
 * `Date.parse` is outside the verified model: the machine reads instants only
 * through this wrapper, an opaque deterministic function to Dafny. The proofs
 * below never depend on a timestamp's value, only on nullness of the fields
 * holding one.
 */
//@ extern
function parseCustodyProposalTimestamp(value: string): number {
  return Date.parse(value);
}

/** The authorization states each provider phase may hold (verification model of the table). */
//@ verify
export function modelValidAuthorizationStatesFor(
  phase: CustodyProposalProviderPhase
): readonly CustodyProposalAuthorizationState[] {
  switch (phase) {
    case "unsent":
    case "submitting":
    case "absent":
    case "not_sent":
    case "never_accepted":
      return ["authorized", "refused"];
    case "pending":
    case "executing":
    case "signed":
    case "failed":
    case "cancelled":
      return [
        "authorized",
        "refused",
        "cancel_requested",
        "cancel_ambiguous",
        "cancel_declined",
        "cancel_retry_requested",
        "cancel_retry_ambiguous",
        "cancel_acknowledged",
      ];
    case "completed":
      return ["authorized", "committed_after_refusal", "refusal_alerted"];
  }
}

/** Whether a proposal's phase demands a provider transaction identity. */
//@ verify
export function modelPhaseRequiresIdentity(phase: CustodyProposalProviderPhase): boolean {
  switch (phase) {
    case "pending":
    case "executing":
    case "completed":
    case "signed":
      return true;
    case "failed":
    case "cancelled":
      return false;
    case "unsent":
    case "submitting":
    case "absent":
    case "not_sent":
    case "never_accepted":
      return false;
  }
}

/** Whether a proposal's phase forbids a provider transaction identity. */
//@ verify
export function modelPhaseForbidsIdentity(phase: CustodyProposalProviderPhase): boolean {
  switch (phase) {
    case "unsent":
    case "submitting":
    case "absent":
    case "not_sent":
    case "never_accepted":
      return true;
    case "pending":
    case "executing":
    case "completed":
    case "signed":
    case "failed":
    case "cancelled":
      return false;
  }
}

/**
 * The durable-state invariant the proposal schema re-checks (fail-closed) on
 * every read, here over the machine's own state type. A state the reducer
 * produces must satisfy it, or the next read of the persisted proposal fails.
 */
//@ verify
export function stateInvariantViolation(
  state: CustodyProposalState
): string | undefined {
  if (
    !modelValidAuthorizationStatesFor(state.providerPhase).includes(
      state.authorizationState
    )
  )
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
  // Written as an if-chain (not a switch) so the function is total in
  // expression form and callable from Dafny specifications.
  const authorizationState = state.authorizationState;
  if (
    (authorizationState === "cancel_requested" || authorizationState === "cancel_ambiguous") &&
    (state.cancelAttempt === 0 || state.cancelDeclinedAt !== null)
  )
    return "Initial cancellation progress cannot contain a previous decline";
  if (
    (authorizationState === "cancel_declined" ||
      authorizationState === "cancel_retry_requested" ||
      authorizationState === "cancel_retry_ambiguous") &&
    (state.cancelAttempt === 0 || state.cancelDeclinedAt === null)
  )
    return "Declined progress must retain its first definitive decline";
  if (authorizationState === "cancel_acknowledged" && state.cancelAcknowledgedAt === null)
    return "Acknowledged progress needs its acknowledgment time";
  if (state.providerPhase === "absent" && state.firstMissingAt === null)
    return "An absent proposal needs its first missing observation time";
  if (modelPhaseRequiresIdentity(state.providerPhase) && state.providerTransactionId === null)
    return "An accepted proposal needs its provider transaction identity";
  if (modelPhaseForbidsIdentity(state.providerPhase) && state.providerTransactionId !== null)
    return "An unaccepted proposal cannot hold an accepted transaction identity";
  return undefined;
}

/**
 * The verification's induction hypothesis — the full fail-closed parse-back
 * condition for durable state, strengthening
 * {@link stateInvariantViolation}: the counter bounds the durable schema
 * re-checks (`int`, `min(0)`, `max(CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT)`),
 * and: a state whose authority is `authorized` or `refused` carries no
 * recorded cancellation decline. States reachable from
 * {@link createCustodyProposalState} satisfy it (no cancellation can be
 * requested before a refusal, and neither state is ever returned to once a
 * cancellation is staged), while the bare invariant alone admits legacy rows
 * it does not — see the counterexample test.
 */
//@ verify
export function stateSatisfiesReachabilityHypothesis(state: CustodyProposalState): boolean {
  if (stateInvariantViolation(state) !== undefined) return false;
  if (state.cancelAttempt < 0 || state.cancelAttempt > CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT)
    return false;
  if (
    state.authorizationState === "authorized" ||
    state.authorizationState === "refused"
  )
    return state.cancelDeclinedAt === null;
  return true;
}

/** Reports whether further observations cannot change the provider outcome. */
//@ verify
export function isTerminalCustodyProposalPhase(
  phase: CustodyProposalProviderPhase
): boolean {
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

/**
 * The observation vocabulary is a subset of the phase vocabulary, but Dafny
 * models them as distinct datatypes; this total conversion lifts an
 * observation into the phase type (identity on values).
 */
//@ verify
function modelObservedPhaseAsProviderPhase(
  phase: CustodyProposalObservedPhase
): CustodyProposalProviderPhase {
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

/** Reports whether an adapter explicitly proved cancellation is still possible. */
//@ verify
export function isCancellableCustodyProposalPhase(
  phase: CustodyProposalProviderPhase
): boolean {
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

/** Alert delivery changes the state; its timestamp records only when delivery happened. */
export function hasUnalertedCustodyProposalRefusal(state: CustodyProposalState): boolean {
  return state.authorizationState === "committed_after_refusal";
}

/**
 * The first cancellation is immediate; later claims retain the five-minute
 * cooldown. Instants are read through {@link parseCustodyProposalTimestamp}.
 */
//@ verify
//@ requires stateInvariantViolation(state) === undefined
//@ ensures \result === true ==> (isCancellableCustodyProposalPhase(state.providerPhase) && state.cancelAttempt < CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT && (state.authorizationState === "refused" || state.authorizationState === "cancel_requested" || state.authorizationState === "cancel_ambiguous" || state.authorizationState === "cancel_declined" || state.authorizationState === "cancel_retry_requested" || state.authorizationState === "cancel_retry_ambiguous"))
export function canRequestCustodyProposalCancellation(
  state: CustodyProposalState,
  at: string
): state is CustodyProposalState & {
  authorizationState: CustodyProposalCancellationReadyAuthorizationState;
} {
  if (
    !isCancellableCustodyProposalPhase(state.providerPhase) ||
    state.cancelAttempt >= CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT
  )
    return false;
  switch (state.authorizationState) {
    case "refused":
      if (state.cancelAttempt === 0) return true;
      break;
    case "cancel_requested":
    case "cancel_ambiguous":
    case "cancel_declined":
    case "cancel_retry_requested":
    case "cancel_retry_ambiguous":
      break;
    case "authorized":
    case "cancel_acknowledged":
    case "committed_after_refusal":
    case "refusal_alerted":
      return false;
  }
  if (state.cancelRequestedAt === null) throw new Error("Cancellation attempt has no timestamp");
  return (
    parseCustodyProposalTimestamp(at) - parseCustodyProposalTimestamp(state.cancelRequestedAt) >=
    CUSTODY_PROPOSAL_CANCELLATION_RETRY_INTERVAL_MS
  );
}

/**
 * The authorization state a staged cancellation claim lands in (verification
 * model). Takes the full authorization vocabulary: the reducer only calls it
 * for the six cancellation-ready states (guarded by
 * {@link canRequestCustodyProposalCancellation}), so the remaining arms are
 * unreachable and identity-valued purely for totality.
 */
//@ verify
export function modelNextAuthorizationAfterCancelRequested(
  authorizationState: CustodyProposalAuthorizationState
): CustodyProposalAuthorizationState {
  switch (authorizationState) {
    case "refused":
    case "cancel_requested":
    case "cancel_ambiguous":
      return "cancel_requested";
    case "cancel_declined":
    case "cancel_retry_requested":
    case "cancel_retry_ambiguous":
      return "cancel_retry_requested";
    // Unreachable: only cancellation-ready states stage a claim.
    case "authorized":
    case "cancel_acknowledged":
    case "committed_after_refusal":
    case "refusal_alerted":
      return authorizationState;
  }
}

/** Whether the kind's provider table has a row for the phase (verification model). */
//@ verify
export function modelProviderRowExists(
  kind: CustodyProposalKind,
  phase: CustodyProposalProviderPhase
): boolean {
  switch (kind) {
    case "transfer":
      switch (phase) {
        case "signed":
          return false;
        default:
          return true;
      }
    case "sign_only":
      switch (phase) {
        case "completed":
          return false;
        default:
          return true;
      }
  }
}

/** Whether the kind accepts the observed phase (verification model). */
//@ verify
export function modelKindObserves(
  kind: CustodyProposalKind,
  phase: CustodyProposalObservedPhase
): boolean {
  switch (kind) {
    case "transfer":
      switch (phase) {
        case "signed":
          return false;
        default:
          return true;
      }
    case "sign_only":
      switch (phase) {
        case "completed":
          return false;
        default:
          return true;
      }
  }
}

/**
 * The provider phases a transition may land in, or undefined when the event is
 * not legal from the phase (verification model of the provider table).
 */
//@ verify
export function modelProviderTargetsFor(
  kind: CustodyProposalKind,
  phase: CustodyProposalProviderPhase,
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalProviderPhase[] | undefined {
  switch (kind) {
    case "transfer":
      return modelTransferProviderTargets(phase, eventType);
    case "sign_only":
      return modelSignOnlyProviderTargets(phase, eventType);
  }
}

//@ verify
function modelTransferProviderTargets(
  phase: CustodyProposalProviderPhase,
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalProviderPhase[] | undefined {
  switch (phase) {
    case "unsent":
      return transferTargetsFromUnsent(eventType);
    case "submitting":
      return transferTargetsFromSubmitting(eventType);
    case "absent":
      return transferTargetsFromAbsent(eventType);
    case "pending":
      return transferTargetsFromPending(eventType);
    case "executing":
      return transferTargetsFromExecuting(eventType);
    case "completed":
      if (eventType === "observed" || eventType === "alert_delivered") return ["completed"];
      return undefined;
    case "failed":
      if (eventType === "observed") return ["failed"];
      return undefined;
    case "cancelled":
      if (eventType === "observed") return ["cancelled"];
      return undefined;
    case "signed":
      return undefined;
    case "not_sent":
    case "never_accepted":
      return undefined;
  }
}

/** Unclaimed transfers: claim, refuse, or any first provider observation. */
//@ verify
function transferTargetsFromUnsent(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalProviderPhase[] | undefined {
  if (eventType === "submission_claimed") return ["submitting"];
  if (eventType === "submission_refused") return ["not_sent"];
  if (eventType === "observed")
    return ["pending", "executing", "completed", "failed", "cancelled"];
  if (eventType === "observed_absent") return ["absent"];
  return undefined;
}

/** In-flight submissions: refuse, or any first provider observation. */
//@ verify
function transferTargetsFromSubmitting(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalProviderPhase[] | undefined {
  if (eventType === "submission_refused") return ["not_sent"];
  if (eventType === "observed")
    return ["pending", "executing", "completed", "failed", "cancelled"];
  if (eventType === "observed_absent") return ["absent"];
  return undefined;
}

/** Missing-provider limbo: refuse, re-observe, or expire after the horizon. */
//@ verify
function transferTargetsFromAbsent(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalProviderPhase[] | undefined {
  if (eventType === "submission_refused") return ["not_sent"];
  if (eventType === "observed")
    return ["pending", "executing", "completed", "failed", "cancelled"];
  if (eventType === "observed_absent") return ["absent", "never_accepted"];
  return undefined;
}

/** Pending transfers: progress, cancellation results, admission refusals. */
//@ verify
function transferTargetsFromPending(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalProviderPhase[] | undefined {
  if (eventType === "observed")
    return ["pending", "executing", "completed", "failed", "cancelled"];
  if (eventType === "observed_absent") return ["pending"];
  if (eventType === "cancel_accepted") return ["pending"];
  if (eventType === "cancel_ambiguous") return ["pending"];
  if (eventType === "cancel_declined") return ["pending"];
  if (eventType === "admission_refused") return ["pending"];
  if (eventType === "cancel_requested") return ["pending"];
  return undefined;
}

/** Executing transfers: progress or cancellation results. */
//@ verify
function transferTargetsFromExecuting(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalProviderPhase[] | undefined {
  if (eventType === "observed")
    return ["pending", "executing", "completed", "failed", "cancelled"];
  if (eventType === "observed_absent") return ["executing"];
  if (eventType === "cancel_accepted") return ["executing"];
  if (eventType === "cancel_ambiguous") return ["executing"];
  if (eventType === "cancel_declined") return ["executing"];
  return undefined;
}

/** The sign-only provider table's rows, shaped like the transfer table's. */
//@ verify
function modelSignOnlyProviderTargets(
  phase: CustodyProposalProviderPhase,
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalProviderPhase[] | undefined {
  switch (phase) {
    case "unsent":
      return signOnlyTargetsFromUnsent(eventType);
    case "submitting":
      return signOnlyTargetsFromSubmitting(eventType);
    case "absent":
      return signOnlyTargetsFromAbsent(eventType);
    case "pending":
      return signOnlyTargetsFromPending(eventType);
    case "executing":
      return signOnlyTargetsFromExecuting(eventType);
    case "signed":
      if (eventType === "observed" || eventType === "signature_withheld") return ["signed"];
      return undefined;
    case "failed":
      if (eventType === "observed") return ["failed"];
      return undefined;
    case "cancelled":
      if (eventType === "observed") return ["cancelled"];
      return undefined;
    case "completed":
      return undefined;
    case "not_sent":
    case "never_accepted":
      return undefined;
  }
}

/** Unclaimed sign-only proposals: claim, refuse, observe, or withdraw admission. */
//@ verify
function signOnlyTargetsFromUnsent(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalProviderPhase[] | undefined {
  if (eventType === "submission_claimed") return ["submitting"];
  if (eventType === "submission_refused") return ["not_sent"];
  if (eventType === "observed")
    return ["pending", "executing", "signed", "failed", "cancelled"];
  if (eventType === "observed_absent") return ["absent"];
  if (eventType === "admission_refused") return ["unsent"];
  return undefined;
}

/** In-flight sign-only submissions: refuse, observe, or withdraw admission. */
//@ verify
function signOnlyTargetsFromSubmitting(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalProviderPhase[] | undefined {
  if (eventType === "submission_refused") return ["not_sent"];
  if (eventType === "observed")
    return ["pending", "executing", "signed", "failed", "cancelled"];
  if (eventType === "observed_absent") return ["absent"];
  if (eventType === "admission_refused") return ["submitting"];
  return undefined;
}

/** Missing-provider limbo for sign-only proposals. */
//@ verify
function signOnlyTargetsFromAbsent(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalProviderPhase[] | undefined {
  if (eventType === "submission_refused") return ["not_sent"];
  if (eventType === "observed")
    return ["pending", "executing", "signed", "failed", "cancelled"];
  if (eventType === "observed_absent") return ["absent", "never_accepted"];
  if (eventType === "admission_refused") return ["absent"];
  return undefined;
}

/** Pending sign-only proposals: progress, cancellation, admission refusals. */
//@ verify
function signOnlyTargetsFromPending(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalProviderPhase[] | undefined {
  if (eventType === "observed")
    return ["pending", "executing", "signed", "failed", "cancelled"];
  if (eventType === "observed_absent") return ["pending"];
  if (eventType === "cancel_accepted") return ["pending"];
  if (eventType === "cancel_ambiguous") return ["pending"];
  if (eventType === "cancel_declined") return ["pending"];
  if (eventType === "admission_refused") return ["pending"];
  if (eventType === "cancel_requested") return ["pending"];
  return undefined;
}

/** Executing sign-only proposals: progress, cancellation, admission refusals. */
//@ verify
function signOnlyTargetsFromExecuting(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalProviderPhase[] | undefined {
  if (eventType === "observed")
    return ["pending", "executing", "signed", "failed", "cancelled"];
  if (eventType === "observed_absent") return ["executing"];
  if (eventType === "cancel_accepted") return ["executing"];
  if (eventType === "cancel_ambiguous") return ["executing"];
  if (eventType === "cancel_declined") return ["executing"];
  if (eventType === "admission_refused") return ["executing"];
  return undefined;
}

/**
 * The authorization states a transition may land in, or undefined when the
 * event is not legal from the state (verification model of the authorization
 * table).
 */
//@ verify
export function modelAuthorizationTargetsFor(
  authorizationState: CustodyProposalAuthorizationState,
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalAuthorizationState[] | undefined {
  switch (authorizationState) {
    case "authorized":
      return authorizationTargetsFromAuthorized(eventType);
    case "refused":
      return authorizationTargetsFromRefused(eventType);
    case "cancel_requested":
      return authorizationTargetsFromCancelRequested(eventType);
    case "cancel_ambiguous":
      return authorizationTargetsFromCancelAmbiguous(eventType);
    case "cancel_declined":
      return authorizationTargetsFromCancelDeclined(eventType);
    case "cancel_retry_requested":
      return authorizationTargetsFromCancelRetryRequested(eventType);
    case "cancel_retry_ambiguous":
      return authorizationTargetsFromCancelRetryAmbiguous(eventType);
    case "cancel_acknowledged":
      return authorizationTargetsFromCancelAcknowledged(eventType);
    case "committed_after_refusal":
      return authorizationTargetsFromCommitted(eventType);
    case "refusal_alerted":
      return authorizationTargetsFromAlerted(eventType);
  }
}

/** Unclaimed authority: submission results, observations, admission refusals. */
//@ verify
function authorizationTargetsFromAuthorized(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalAuthorizationState[] | undefined {
  if (eventType === "submission_claimed") return ["authorized"];
  if (eventType === "submission_refused") return ["authorized"];
  if (eventType === "observed") return ["authorized"];
  if (eventType === "observed_absent") return ["authorized"];
  if (eventType === "admission_refused") return ["refused"];
  if (eventType === "signature_withheld") return ["refused"];
  return undefined;
}

/** Refused authority: observations, refusals, or a first staged cancellation. */
//@ verify
function authorizationTargetsFromRefused(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalAuthorizationState[] | undefined {
  if (eventType === "observed") return ["refused", "committed_after_refusal"];
  if (eventType === "observed_absent") return ["refused"];
  if (eventType === "admission_refused") return ["refused"];
  if (eventType === "submission_refused") return ["refused"];
  if (eventType === "cancel_requested") return ["cancel_requested"];
  return undefined;
}

/** First staged cancellation: progress, retry, or definitive results. */
//@ verify
function authorizationTargetsFromCancelRequested(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalAuthorizationState[] | undefined {
  if (eventType === "observed") return ["cancel_requested", "committed_after_refusal"];
  if (eventType === "observed_absent") return ["cancel_requested"];
  if (eventType === "admission_refused") return ["cancel_requested"];
  if (eventType === "cancel_requested") return ["cancel_requested"];
  if (eventType === "cancel_accepted") return ["cancel_acknowledged"];
  if (eventType === "cancel_ambiguous") return ["cancel_ambiguous"];
  if (eventType === "cancel_declined") return ["cancel_declined"];
  return undefined;
}

/** Ambiguous first claim: progress, retry, or definitive results. */
//@ verify
function authorizationTargetsFromCancelAmbiguous(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalAuthorizationState[] | undefined {
  if (eventType === "observed") return ["cancel_ambiguous", "committed_after_refusal"];
  if (eventType === "observed_absent") return ["cancel_ambiguous"];
  if (eventType === "admission_refused") return ["cancel_ambiguous"];
  if (eventType === "cancel_requested") return ["cancel_requested"];
  if (eventType === "cancel_accepted") return ["cancel_acknowledged"];
  if (eventType === "cancel_ambiguous") return ["cancel_ambiguous"];
  if (eventType === "cancel_declined") return ["cancel_declined"];
  return undefined;
}

/** Definitively declined: re-stage as a retry or stay declined. */
//@ verify
function authorizationTargetsFromCancelDeclined(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalAuthorizationState[] | undefined {
  if (eventType === "observed") return ["cancel_declined", "committed_after_refusal"];
  if (eventType === "observed_absent") return ["cancel_declined"];
  if (eventType === "admission_refused") return ["cancel_declined"];
  if (eventType === "cancel_requested") return ["cancel_retry_requested"];
  if (eventType === "cancel_declined") return ["cancel_declined"];
  return undefined;
}

/** Retry claimed: progress, definitive results, or acknowledge. */
//@ verify
function authorizationTargetsFromCancelRetryRequested(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalAuthorizationState[] | undefined {
  if (eventType === "observed") return ["cancel_retry_requested", "committed_after_refusal"];
  if (eventType === "observed_absent") return ["cancel_retry_requested"];
  if (eventType === "admission_refused") return ["cancel_retry_requested"];
  if (eventType === "cancel_requested") return ["cancel_retry_requested"];
  if (eventType === "cancel_accepted") return ["cancel_acknowledged"];
  if (eventType === "cancel_ambiguous") return ["cancel_retry_ambiguous"];
  if (eventType === "cancel_declined") return ["cancel_declined"];
  return undefined;
}

/** Ambiguous retry: progress, definitive results, or acknowledge. */
//@ verify
function authorizationTargetsFromCancelRetryAmbiguous(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalAuthorizationState[] | undefined {
  if (eventType === "observed") return ["cancel_retry_ambiguous", "committed_after_refusal"];
  if (eventType === "observed_absent") return ["cancel_retry_ambiguous"];
  if (eventType === "admission_refused") return ["cancel_retry_ambiguous"];
  if (eventType === "cancel_requested") return ["cancel_retry_requested"];
  if (eventType === "cancel_accepted") return ["cancel_acknowledged"];
  if (eventType === "cancel_ambiguous") return ["cancel_retry_ambiguous"];
  if (eventType === "cancel_declined") return ["cancel_declined"];
  return undefined;
}

/** Acknowledged cancellation: observations or a repeated acknowledgment. */
//@ verify
function authorizationTargetsFromCancelAcknowledged(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalAuthorizationState[] | undefined {
  if (eventType === "observed") return ["cancel_acknowledged", "committed_after_refusal"];
  if (eventType === "observed_absent") return ["cancel_acknowledged"];
  if (eventType === "admission_refused") return ["cancel_acknowledged"];
  if (eventType === "cancel_accepted") return ["cancel_acknowledged"];
  return undefined;
}

/** Committed over a refusal: only alert delivery remains. */
//@ verify
function authorizationTargetsFromCommitted(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalAuthorizationState[] | undefined {
  if (eventType === "observed") return ["committed_after_refusal"];
  if (eventType === "alert_delivered") return ["refusal_alerted"];
  return undefined;
}

/** Alerted refusal: terminal for the authorization state. */
//@ verify
function authorizationTargetsFromAlerted(
  eventType: CustodyProposalEvent["type"]
): readonly CustodyProposalAuthorizationState[] | undefined {
  if (eventType === "observed") return ["refusal_alerted"];
  if (eventType === "alert_delivered") return ["refusal_alerted"];
  return undefined;
}

//@ verify
function rejected(reason: string): CustodyProposalStepResult {
  return { outcome: "rejected", reason };
}

//@ verify
//@ requires stateSatisfiesReachabilityHypothesis(state)
//@ requires modelProviderTargetsFor(kind, state.providerPhase, event.type) !== undefined
//@ requires modelAuthorizationTargetsFor(state.authorizationState, event.type) !== undefined
//@ requires event.type !== "observed" || modelKindObserves(kind, event.phase)
//@ ensures \result.outcome !== "table_violation"
//@ ensures \result.outcome !== "stepped" || (modelEventPreservesTables(kind, state, event, \result.next) && stateInvariantViolation(\result.next) === undefined && stateSatisfiesReachabilityHypothesis(\result.next))
function observed(
  kind: CustodyProposalKind,
  state: CustodyProposalState,
  event: CustodyProposalEvent
): CustodyProposalStepResult {
  if (event.type !== "observed") return rejected("Unreachable: dispatch is by event type");
  // Extracted so the switch below is on a declared-union local (the emitter
  // cannot switch on a constructor field directly).
  const phase = event.phase;
  if (
    state.providerTransactionId !== null &&
    state.providerTransactionId !== event.providerTransactionId
  ) {
    return rejected("Provider transaction identity changed");
  }
  if (isTerminalCustodyProposalPhase(state.providerPhase)) {
    return state.providerPhase === modelObservedPhaseAsProviderPhase(phase)
      ? { outcome: "stepped", next: state, effects: [] }
      : rejected("Terminal provider outcomes cannot change");
  }
  const next: CustodyProposalState = {
    ...state,
    providerPhase: modelObservedPhaseAsProviderPhase(phase),
    providerTransactionId: event.providerTransactionId,
    providerStatus: event.providerStatus,
    providerSubStatus: event.providerSubStatus,
    firstMissingAt: null,
  };
  switch (phase) {
    case "signed":
      return { outcome: "stepped", next, effects: [] };
    case "pending":
    case "executing":
      return {
        outcome: "stepped",
        next,
        effects: [{ type: "payment_status", status: "processing" }],
      };
    case "completed": {
      const effects: CustodyProposalEffect[] = [
        { type: "payment_status", status: "confirmed" },
        { type: "close_audit_intent", outcome: "success" },
      ];
      if (state.authorizationState !== "authorized")
        next.authorizationState = "committed_after_refusal";
      return { outcome: "stepped", next, effects };
    }
    case "failed":
    case "cancelled":
      return {
        outcome: "stepped",
        next,
        effects: [
          { type: "payment_status", status: "failed" },
          { type: "close_audit_intent", outcome: "failure" },
        ],
      };
  }
}

//@ verify
//@ requires stateSatisfiesReachabilityHypothesis(state)
//@ requires modelProviderTargetsFor(kind, state.providerPhase, event.type) !== undefined
//@ requires modelAuthorizationTargetsFor(state.authorizationState, event.type) !== undefined
//@ ensures \result.outcome !== "table_violation"
//@ ensures \result.outcome !== "stepped" || (modelEventPreservesTables(kind, state, event, \result.next) && stateInvariantViolation(\result.next) === undefined && stateSatisfiesReachabilityHypothesis(\result.next))
function cancellation(
  kind: CustodyProposalKind,
  state: CustodyProposalState,
  event: CustodyProposalEvent
): CustodyProposalStepResult {
  switch (event.type) {
    case "cancel_requested": {
      if (!canRequestCustodyProposalCancellation(state, event.at))
        return rejected("Cancellation requires a pending refusal and an elapsed retry cooldown");
      const authorizationState = modelNextAuthorizationAfterCancelRequested(
        state.authorizationState
      );
      return {
        outcome: "stepped",
        next: {
          ...state,
          authorizationState,
          cancelAttempt: state.cancelAttempt + 1,
          cancelRequestedAt: event.at,
        },
        effects:
          state.authorizationState === "refused"
            ? [{ type: "audit", event: "proposal_cancellation_requested" }]
            : [],
      };
    }
    case "cancel_accepted":
      if (state.authorizationState === "cancel_acknowledged")
        return { outcome: "stepped", next: state, effects: [] };
      return {
        outcome: "stepped",
        next: {
          ...state,
          authorizationState: "cancel_acknowledged",
          cancelAcknowledgedAt: event.at,
        },
        effects: [{ type: "audit", event: "proposal_cancellation_accepted" }],
      };
    case "cancel_ambiguous":
      switch (state.authorizationState) {
        case "cancel_requested":
          return {
            outcome: "stepped",
            next: { ...state, authorizationState: "cancel_ambiguous" },
            effects: [],
          };
        case "cancel_retry_requested":
          return {
            outcome: "stepped",
            next: { ...state, authorizationState: "cancel_retry_ambiguous" },
            effects: [],
          };
        case "cancel_ambiguous":
        case "cancel_retry_ambiguous":
          return { outcome: "stepped", next: state, effects: [] };
        case "authorized":
        case "refused":
        case "cancel_declined":
        case "cancel_acknowledged":
        case "committed_after_refusal":
        case "refusal_alerted":
          return rejected("Cancellation must be staged before an ambiguous result");
      }
      // The inner switch is exhaustive, so this break is unreachable; it keeps
      // the two arms independent for the emitter.
      break;
    case "cancel_declined":
      switch (state.authorizationState) {
        case "cancel_requested":
        case "cancel_ambiguous":
          return {
            outcome: "stepped",
            next: {
              ...state,
              authorizationState: "cancel_declined",
              cancelDeclinedAt: event.at,
            },
            effects: [{ type: "audit", event: "proposal_cancellation_declined" }],
          };
        case "cancel_retry_requested":
        case "cancel_retry_ambiguous":
          return {
            outcome: "stepped",
            next: { ...state, authorizationState: "cancel_declined" },
            effects: [],
          };
        case "cancel_declined":
          return { outcome: "stepped", next: state, effects: [] };
        case "authorized":
        case "refused":
        case "cancel_acknowledged":
        case "committed_after_refusal":
        case "refusal_alerted":
          return rejected("Cancellation must be staged before a decline");
      }
      // The inner switch is exhaustive, so this break is unreachable; it keeps
      // the arm independent for the emitter.
      break;
    default:
      // Unreachable in the wired machine: dispatch only routes the four
      // cancellation event types here.
      return rejected("Unreachable: dispatch is by event type");
  }
}

/**
 * Whether `next` lands inside both transition tables for `(state, event)` —
 * the membership check {@link stepCustodyProposal} enforces after reducing.
 */
//@ verify
function modelEventPreservesTables(
  kind: CustodyProposalKind,
  state: CustodyProposalState,
  event: CustodyProposalEvent,
  next: CustodyProposalState
): boolean {
  const providerTargets = modelProviderTargetsFor(kind, state.providerPhase, event.type);
  if (providerTargets === undefined || !providerTargets.includes(next.providerPhase))
    return false;
  const authorizationTargets = modelAuthorizationTargetsFor(state.authorizationState, event.type);
  if (
    authorizationTargets === undefined ||
    !authorizationTargets.includes(next.authorizationState)
  )
    return false;
  return true;
}

/**
 * The reducer: the only legal state change for a normalized event. Callers
 * persist state, payment projections and audit effects in the same versioned
 * transaction. Provider requests and alert delivery run only after that
 * transaction commits.
 *
 * The contract mirrors the dispatch: the requires state that the event is
 * table-legal for this state (checked by {@link stepCustodyProposal} before
 * calling), and the ensures state that a stepped result lands back inside the
 * tables and preserves the invariant and the reachability hypothesis.
 */
//@ verify
//@ requires stateSatisfiesReachabilityHypothesis(state)
//@ requires modelProviderTargetsFor(kind, state.providerPhase, event.type) !== undefined
//@ requires modelAuthorizationTargetsFor(state.authorizationState, event.type) !== undefined
//@ requires event.type !== "observed" || modelKindObserves(kind, event.phase)
//@ ensures \result.outcome !== "table_violation"
//@ ensures \result.outcome !== "stepped" || (modelEventPreservesTables(kind, state, event, \result.next) && stateInvariantViolation(\result.next) === undefined && stateSatisfiesReachabilityHypothesis(\result.next))
function reduceCustodyProposal(
  kind: CustodyProposalKind,
  state: CustodyProposalState,
  event: CustodyProposalEvent
): CustodyProposalStepResult {
  switch (event.type) {
    case "submission_claimed":
      return {
        outcome: "stepped",
        next: { ...state, providerPhase: "submitting", submissionStartedAt: event.at },
        effects: [],
      };
    case "submission_refused":
      return {
        outcome: "stepped",
        next: { ...state, providerPhase: "not_sent" },
        effects: [
          { type: "payment_status", status: "failed" },
          { type: "close_audit_intent", outcome: "failure" },
        ],
      };
    case "observed":
      return observed(kind, state, event);
    case "observed_absent": {
      if (!modelPhaseForbidsIdentity(state.providerPhase))
        return { outcome: "stepped", next: state, effects: [] };
      const firstMissingAt = state.providerPhase === "absent" ? state.firstMissingAt : event.at;
      if (firstMissingAt === null) return { outcome: "absent_observation_missing" };
      const expired =
        state.providerPhase === "absent" &&
        parseCustodyProposalTimestamp(event.at) - parseCustodyProposalTimestamp(firstMissingAt) >=
          CUSTODY_PROPOSAL_ABSENCE_HORIZON_MS;
      return {
        outcome: "stepped",
        next: {
          ...state,
          providerPhase: expired ? "never_accepted" : "absent",
          firstMissingAt,
        },
        effects: expired
          ? [
              { type: "payment_status", status: "failed" },
              { type: "close_audit_intent", outcome: "failure" },
            ]
          : [],
      };
    }
    case "admission_refused":
      if (state.authorizationState !== "authorized")
        return { outcome: "stepped", next: state, effects: [] };
      return {
        outcome: "stepped",
        next: {
          ...state,
          authorizationState: "refused",
          refusal: { at: event.at, reason: event.reason, message: event.message },
        },
        effects: [{ type: "audit", event: "proposal_refused" }],
      };
    case "signature_withheld":
      return {
        outcome: "stepped",
        next: {
          ...state,
          authorizationState: "refused",
          refusal: {
            at: event.at,
            reason: "request_ended",
            message: "The signing request ended before its signature was returned",
          },
        },
        effects: [{ type: "audit", event: "proposal_refused" }],
      };
    case "cancel_requested":
    case "cancel_accepted":
    case "cancel_declined":
    case "cancel_ambiguous":
      return cancellation(kind, state, event);
    case "alert_delivered":
      if (state.authorizationState === "refusal_alerted")
        return { outcome: "stepped", next: state, effects: [] };
      return {
        outcome: "stepped",
        next: { ...state, authorizationState: "refusal_alerted", alertedAt: event.at },
        effects: [{ type: "audit", event: "proposal_refusal_alerted" }],
      };
  }
}

/**
 * One guarded step of the machine — the verified core. Enforces the complete
 * state tables before and after reducing the event, with the reducer's
 * defensive throws surfaced as result outcomes for
 * {@link transitionCustodyProposal} to re-raise.
 */
//@ verify
//@ requires stateSatisfiesReachabilityHypothesis(state)
//@ ensures \result.outcome !== "stepped" || (stateInvariantViolation(\result.next) === undefined && stateSatisfiesReachabilityHypothesis(\result.next))
//@ ensures \result.outcome !== "table_violation"
export function stepCustodyProposal(
  kind: CustodyProposalKind,
  state: CustodyProposalState,
  event: CustodyProposalEvent
): CustodyProposalStepResult {
  // Each kind owns one terminal provider outcome; the other kind's cannot be stored.
  if (!modelProviderRowExists(kind, state.providerPhase))
    return rejected("The stored outcome does not belong to this proposal kind");
  // Checked before the reducer: a foreign outcome is a caller error, not a table violation.
  if (
    event.type === "observed" &&
    !modelKindObserves(kind, event.phase)
  )
    return rejected("The provider outcome does not belong to this proposal kind");
  const providerTargets = modelProviderTargetsFor(kind, state.providerPhase, event.type);
  const authorizationTargets = modelAuthorizationTargetsFor(
    state.authorizationState,
    event.type
  );
  if (providerTargets === undefined || authorizationTargets === undefined)
    return rejected("The event is not allowed from this proposal state");
  const result = reduceCustodyProposal(kind, state, event);
  if (result.outcome !== "stepped") return result;
  if (!modelEventPreservesTables(kind, state, event, result.next))
    return { outcome: "table_violation" };
  return result;
}

/**
 * The public transition of `./custody-proposals.ts`: the verified
 * {@link stepCustodyProposal} core, with its outcomes mapped back to the
 * shipped result shape, including the reducer's defensive throws.
 */
export function transitionCustodyProposal(
  kind: CustodyProposalKind,
  state: CustodyProposalState,
  event: CustodyProposalEvent
): CustodyProposalTransition {
  const step = stepCustodyProposal(kind, state, event);
  switch (step.outcome) {
    case "stepped":
      return kind === "sign_only"
        ? {
            next: step.next,
            // Sign-only never owns a payment or its audit intent. Operator requests retain
            // the existing route-level cancellation audit; the proposal records its refusal.
            effects: [],
          }
        : { next: step.next, effects: step.effects };
    case "rejected":
      return { rejected: step.reason };
    case "table_violation":
      throw new Error("The custody proposal reducer violated its transition table");
    case "absent_observation_missing":
      throw new Error("Absent proposal has no first observation");
    case "cancel_attempt_unstamped":
      throw new Error("Cancellation attempt has no timestamp");
  }
}

/** Eligibility comes from durable stages, never provider status text. */
export function canCancelCustodySigningProposal(state: CustodyProposalState): boolean {
  return (
    !isTerminalCustodyProposalPhase(state.providerPhase) &&
    state.authorizationState === "authorized" &&
    (modelPhaseForbidsIdentity(state.providerPhase) ||
      isCancellableCustodyProposalPhase(state.providerPhase))
  );
}

/** A transfer can be stopped while its submission is in flight or awaiting execution. */
export function canCancelCustodyTransferProposal(state: CustodyProposalState): boolean {
  return (
    state.providerPhase === "submitting" || isCancellableCustodyProposalPhase(state.providerPhase)
  );
}

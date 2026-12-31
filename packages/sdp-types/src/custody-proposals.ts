import { z } from "zod";
import {
  CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT,
  stateInvariantViolation,
  type CustodyProposalAuthorizationState as MachineCustodyProposalAuthorizationState,
  type CustodyProposalEvent as MachineCustodyProposalEvent,
  type CustodyProposalKind as MachineCustodyProposalKind,
  type CustodyProposalProviderPhase as MachineCustodyProposalProviderPhase,
  type CustodyProposalState as MachineCustodyProposalState,
} from "./custody-proposal-machine";

// The transition logic (reducer, guards, predicates) lives in
// ./custody-proposal-machine, isolated as pure logic for formal verification
// with LemmaScript/Dafny — see docs/verification/custody-proposal-machine.md.
// This module owns the durable schemas and the literal tables (their literal
// types are public API) and re-exports the machine's verified functions.
export {
  CUSTODY_PROPOSAL_ABSENCE_HORIZON_MS,
  CUSTODY_PROPOSAL_CANCELLATION_RETRY_INTERVAL_MS,
  CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT,
  canCancelCustodySigningProposal,
  canCancelCustodyTransferProposal,
  canRequestCustodyProposalCancellation,
  createCustodyProposalState,
  hasUnalertedCustodyProposalRefusal,
  isCancellableCustodyProposalPhase,
  isTerminalCustodyProposalPhase,
  transitionCustodyProposal,
} from "./custody-proposal-machine";

export const CUSTODY_PROPOSAL_KINDS = ["transfer", "sign_only"] as const;
export type CustodyProposalKind = (typeof CUSTODY_PROPOSAL_KINDS)[number];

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

/** Provider phases that still require observation, including ambiguous submission. */
export const CUSTODY_PROPOSAL_ACTIVE_PHASES = [
  "unsent",
  "submitting",
  "absent",
  "pending",
  "executing",
] as const satisfies readonly CustodyProposalProviderPhase[];

/** Provider acceptance was recorded and observation can still advance the proposal. */
export const CUSTODY_PROPOSAL_ACCEPTED_ACTIVE_PHASES = [
  "pending",
  "executing",
] as const satisfies readonly CustodyProposalProviderPhase[];

/** Missing-provider progress retains its first authenticated absence observation. */
export const CUSTODY_PROPOSAL_MISSING_PHASES = [
  "absent",
  "never_accepted",
] as const satisfies readonly CustodyProposalProviderPhase[];

/** Terminal observations cannot be replaced by a later observation. */
export const CUSTODY_PROPOSAL_TERMINAL_PHASES = [
  "completed",
  "signed",
  "failed",
  "cancelled",
  "not_sent",
  "never_accepted",
] as const satisfies readonly CustodyProposalProviderPhase[];

/** Adapters map only explicitly cancellable provider statuses to pending. */
export const CUSTODY_PROPOSAL_CANCELLABLE_PHASES = [
  "pending",
] as const satisfies readonly CustodyProposalProviderPhase[];

/** A local pre-send refusal is legal only before an accepted provider transaction. */
export const CUSTODY_PROPOSAL_SUBMISSION_REFUSABLE_PHASES = [
  "unsent",
  "submitting",
  "absent",
] as const satisfies readonly CustodyProposalProviderPhase[];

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

/** Authority states that may claim a cancellation attempt, including ambiguous retry. */
export const CUSTODY_PROPOSAL_CANCELLATION_READY_AUTHORIZATION_STATES = [
  "refused",
  "cancel_requested",
  "cancel_ambiguous",
  "cancel_declined",
  "cancel_retry_requested",
  "cancel_retry_ambiguous",
] as const satisfies readonly CustodyProposalAuthorizationState[];

/** Authorization states that can stage a cancellation after their retry cooldown. */
export type CustodyProposalCancellationReadyAuthorizationState =
  (typeof CUSTODY_PROPOSAL_CANCELLATION_READY_AUTHORIZATION_STATES)[number];

/** A definitive result can still arrive for the current cancellation attempt. */
export const CUSTODY_PROPOSAL_CANCELLATION_IN_FLIGHT_AUTHORIZATION_STATES = [
  "cancel_requested",
  "cancel_ambiguous",
  "cancel_retry_requested",
  "cancel_retry_ambiguous",
] as const satisfies readonly CustodyProposalAuthorizationState[];

/** Completed refusals leave the outbox by changing to refusal_alerted. */
export const CUSTODY_PROPOSAL_UNALERTED_AUTHORIZATION_STATES = [
  "committed_after_refusal",
] as const satisfies readonly CustodyProposalAuthorizationState[];

/** Normalized provider observations accepted by the transition function. */
export const CUSTODY_PROPOSAL_OBSERVED_PHASES = [
  "pending",
  "executing",
  "completed",
  "signed",
  "failed",
  "cancelled",
] as const satisfies readonly CustodyProposalProviderPhase[];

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
export type CustodySigningFailureReason = (typeof CUSTODY_SIGNING_FAILURE_REASONS)[number];

/** System audit outcomes emitted by one successful proposal transition. */
export const CUSTODY_PROPOSAL_AUDIT_EVENTS = [
  "proposal_refused",
  "proposal_cancellation_requested",
  "proposal_cancellation_accepted",
  "proposal_cancellation_declined",
  "proposal_refusal_alerted",
] as const;

/** A provider's progress in the custody proposal lifecycle. */
export type CustodyProposalProviderPhase = (typeof CUSTODY_PROPOSAL_PROVIDER_PHASES)[number];

/** SDP's durable authority and cancellation decision for a proposal. */
export type CustodyProposalAuthorizationState =
  (typeof CUSTODY_PROPOSAL_AUTHORIZATION_STATES)[number];

const timestampSchema = z.string().datetime();

/** The first refusal is retained even if the principal later regains access. */
export const custodyProposalRefusalSchema = z.strictObject({
  at: timestampSchema,
  reason: z.string().min(1),
  message: z.string().min(1),
});

/** Complete durable state; unknown fields and malformed timestamps fail closed. */
export const custodyProposalStateSchema = z
  .strictObject({
    providerPhase: z.enum(CUSTODY_PROPOSAL_PROVIDER_PHASES),
    authorizationState: z.enum(CUSTODY_PROPOSAL_AUTHORIZATION_STATES),
    providerTransactionId: z.string().min(1).nullable(),
    providerStatus: z.string().min(1).nullable(),
    providerSubStatus: z.string().nullable(),
    submissionStartedAt: timestampSchema.nullable(),
    firstMissingAt: timestampSchema.nullable(),
    refusal: custodyProposalRefusalSchema.nullable(),
    /** Monotonic cancellation claim identity; zero means no recorded attempt. */
    cancelAttempt: z.number().int().min(0).max(CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT),
    /** Latest durable cancellation attempt, including calls with an ambiguous result. */
    cancelRequestedAt: timestampSchema.nullable(),
    /** First definitive cancellation decline; ambiguous attempts never set it. */
    cancelDeclinedAt: timestampSchema.nullable(),
    cancelAcknowledgedAt: timestampSchema.nullable(),
    alertedAt: timestampSchema.nullable(),
  })
  .superRefine((state, context) => {
    const violation = stateInvariantViolation(state);
    if (violation !== undefined) context.addIssue({ code: "custom", message: violation });
  });

/** Provider-neutral durable state, parsed before use by repositories. */
export type CustodyProposalState = z.infer<typeof custodyProposalStateSchema>;

/** Events contain facts; the reducer alone determines their legal consequences. */
export const custodyProposalEventSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("submission_claimed"), at: timestampSchema }),
  z.strictObject({
    type: z.literal("submission_refused"),
    at: timestampSchema,
    error: z.string().min(1),
  }),
  z.strictObject({
    type: z.literal("observed"),
    at: timestampSchema,
    phase: z.enum(CUSTODY_PROPOSAL_OBSERVED_PHASES),
    providerTransactionId: z.string().min(1),
    providerStatus: z.string().min(1),
    providerSubStatus: z.string().nullable(),
  }),
  z.strictObject({ type: z.literal("observed_absent"), at: timestampSchema }),
  z.strictObject({
    type: z.literal("admission_refused"),
    at: timestampSchema,
    reason: z.string().min(1),
    message: z.string().min(1),
  }),
  z.strictObject({ type: z.literal("signature_withheld"), at: timestampSchema }),
  z.strictObject({ type: z.literal("cancel_requested"), at: timestampSchema }),
  z.strictObject({ type: z.literal("cancel_accepted"), at: timestampSchema }),
  z.strictObject({ type: z.literal("cancel_ambiguous"), at: timestampSchema }),
  z.strictObject({ type: z.literal("cancel_declined"), at: timestampSchema }),
  z.strictObject({ type: z.literal("alert_delivered"), at: timestampSchema }),
]);

/** A parsed submission, observation, authority decision or delivery acknowledgment. */
export type CustodyProposalEvent = z.infer<typeof custodyProposalEventSchema>;

/** External effects describe durable work, never I/O inside the state transaction. */
export const custodyProposalEffectSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("audit"), event: z.enum(CUSTODY_PROPOSAL_AUDIT_EVENTS) }),
  z.strictObject({
    type: z.literal("payment_status"),
    status: z.enum(["processing", "confirmed", "failed"]),
  }),
  z.strictObject({
    type: z.literal("close_audit_intent"),
    outcome: z.enum(["success", "failure"]),
  }),
]);

/** Atomic payment projections and audit work. */
export type CustodyProposalEffect = z.infer<typeof custodyProposalEffectSchema>;

/** A transition rejection leaves every durable field unchanged. */
export type CustodyProposalTransition =
  | { next: CustodyProposalState; effects: readonly CustodyProposalEffect[] }
  | { rejected: string };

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

function continuingAuthorization<State extends CustodyProposalAuthorizationState>(state: State) {
  return {
    observed: [state, "committed_after_refusal"],
    observed_absent: [state],
    admission_refused: [state],
  } as const;
}

/** Every authorization state names its legal events and resulting states. */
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
export const CUSTODY_PROPOSAL_OBSERVED_PHASES_BY_KIND = {
  transfer: ["pending", "executing", "completed", "failed", "cancelled"],
  sign_only: ["pending", "executing", "signed", "failed", "cancelled"],
} as const satisfies Record<
  CustodyProposalKind,
  readonly (typeof CUSTODY_PROPOSAL_OBSERVED_PHASES)[number][]
>;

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

/** Reports whether a proposal records an authenticated missing-provider observation. */
export function isMissingCustodyProposalPhase(
  phase: CustodyProposalProviderPhase
): phase is (typeof CUSTODY_PROPOSAL_MISSING_PHASES)[number] {
  return CUSTODY_PROPOSAL_MISSING_PHASES.some((candidate) => candidate === phase);
}

/** A late definitive result is still valid for the same unresolved attempt. */
export function isCustodyProposalCancellationInFlight(state: CustodyProposalState): boolean {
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
    default: {
      const exhaustive: never = state.authorizationState;
      return exhaustive;
    }
  }
}

/**
 * Compile-time alignment between the durable schemas and literal tables above
 * (the source of truth) and the verified machine model's hand-written types:
 * every pair must be mutually assignable, so the re-exported machine functions
 * and these schemas always describe the same state and events.
 */
type Aligned<A, B> = A extends B ? (B extends A ? true : false) : false;
const _machineAlignment: [
  Aligned<CustodyProposalKind, MachineCustodyProposalKind>,
  Aligned<CustodyProposalProviderPhase, MachineCustodyProposalProviderPhase>,
  Aligned<CustodyProposalAuthorizationState, MachineCustodyProposalAuthorizationState>,
  Aligned<CustodyProposalState, MachineCustodyProposalState>,
  Aligned<CustodyProposalEvent, MachineCustodyProposalEvent>,
] = [true, true, true, true, true];
void _machineAlignment;

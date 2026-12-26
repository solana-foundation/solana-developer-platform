/**
 * Telemetry- and persistence-facing definitions for the custody proposal
 * machine: the zod schemas that validate state and events at the persistence
 * boundary, layered over the pure decision core in
 * `./custody-proposal-machine` (which this module re-exports).
 *
 * The schemas fail closed: malformed persisted state and external event data
 * never parse, and the full durable-state invariant
 * (`stateInvariantViolation`, shared with the reducer) is re-checked on every
 * read. The compile-time `_SchemaMatches*` aliases pin each schema's inferred
 * type to the machine's hand-written types, so a schema that drifts from the
 * verified core fails to typecheck.
 */

import { z } from "zod";
import {
  CUSTODY_PROPOSAL_AUDIT_EVENTS,
  CUSTODY_PROPOSAL_AUTHORIZATION_STATES,
  CUSTODY_PROPOSAL_MAX_CANCEL_ATTEMPT,
  CUSTODY_PROPOSAL_OBSERVED_PHASES,
  CUSTODY_PROPOSAL_PROVIDER_PHASES,
  stateInvariantViolation,
  type CustodyProposalEffect,
  type CustodyProposalEvent,
  type CustodyProposalState,
} from "./custody-proposal-machine";

export * from "./custody-proposal-machine";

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

type Assert<T extends true> = T;

// The schema infers exactly the verified machine's state type.
type _SchemaStateMatchesMachine = Assert<
  z.infer<typeof custodyProposalStateSchema> extends CustodyProposalState
    ? CustodyProposalState extends z.infer<typeof custodyProposalStateSchema>
      ? true
      : false
    : false
>;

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

// The schema infers exactly the verified machine's event type.
type _SchemaEventMatchesMachine = Assert<
  z.infer<typeof custodyProposalEventSchema> extends CustodyProposalEvent
    ? CustodyProposalEvent extends z.infer<typeof custodyProposalEventSchema>
      ? true
      : false
    : false
>;

/** Atomic payment projections and audit work. */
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

// The schema infers exactly the verified machine's effect type.
type _SchemaEffectMatchesMachine = Assert<
  z.infer<typeof custodyProposalEffectSchema> extends CustodyProposalEffect
    ? CustodyProposalEffect extends z.infer<typeof custodyProposalEffectSchema>
      ? true
      : false
    : false
>;

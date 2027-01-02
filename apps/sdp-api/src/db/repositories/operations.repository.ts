import { randomUUID } from "node:crypto";
import { isDecimalString } from "@sdp/solana/amount";
import { SDP_ENVIRONMENTS, type SdpEnvironment } from "@sdp/types/api-keys";
import {
  CUSTODY_ASYNC_CANCELLABLE_STATUSES,
  CUSTODY_EXECUTION_LANES,
} from "@sdp/types/custody-async-transactions";
import {
  isTerminalOperationStatus,
  NON_MOVEMENT_OPERATION_STATUSES,
  OPERATION_STATUSES,
  OPERATION_TRANSITIONS,
  type Operation,
  type OperationIntent,
  type OperationNextAction,
  type OperationProposalBinding,
  type OperationReference,
  type OperationSource,
  type OperationStatus,
  type OperationStatusFilter,
  type OperationTerms,
  operationIntentSchema,
  operationNextActionSchema,
  operationPayoutTermsSchema,
  operationProposalBindingSchema,
  operationQuoteDetailsSchema,
  operationReferenceSchema,
  operationSchema,
  operationSourceSchema,
  operationSwapTermsSchema,
  operationTermsSchema,
  operationTransactionSummarySchema,
  operationTransitionRequiresResourceReference,
  readableOperationNextActionSchema,
  SDP_PROGRESS_OPERATION_STATUSES,
  splitOperationQuote,
  TERMINAL_OPERATION_STATUSES,
} from "@sdp/types/operations";
import {
  normalizeNullableStoredTimestamp,
  parseStoredTimestamp,
  timestampInputSchema,
} from "@sdp/types/timestamps";
import { z } from "zod";
import { notifyChangeWithin } from "@/db/change-notifications";
import type { DatabaseClient, DatabaseExecutor } from "@/db/client";
import { OPERATION_WAKE_CHANNEL } from "@/db/operation-notifications";
import { sqlLiteralList } from "@/db/postgres-utils";
import { watchEarnCustomerRoute } from "@/db/repositories/earn-customer-routes.repository";
import { releaseCurrentRedemptionReleaseWithin } from "@/db/repositories/earn-redemption-release.repository";
import {
  acceptQueuedWithdrawalWithin,
  releaseWalletBuildAddress,
} from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import { conflict, internalError, notFound } from "@/lib/errors";
import { type MoneyPrincipal, moneyPrincipalSchema } from "@/lib/money-principal";
import { OPERATION_WORKER_LEASE_MS } from "@/services/earn/operation-worker-budget";

const RECENT_OPERATION_EXECUTION_SQL = `error IS NULL
  AND (next_action ->> 'type') IS DISTINCT FROM 'sign_in_provider'
  AND status IN (${sqlLiteralList(SDP_PROGRESS_OPERATION_STATUSES)})
  AND EXISTS (SELECT 1 FROM operation_attempts attempt
    WHERE attempt.operation_id = operations.id
      AND attempt.organization_id = operations.organization_id
      AND attempt.project_id = operations.project_id
      AND attempt.environment = operations.environment
      AND attempt.action_id = operations.action_id
      AND attempt.action_version = operations.action_version
      AND sdp_parse_timestamp(attempt.execution_requested_at) > now() - interval '2 minutes')`;

/** Every operation access carries exact tenant, project and cluster scope. */
export interface OperationScope {
  organizationId: string;
  projectId: string;
  environment: SdpEnvironment;
}

/** Address-filtered history names one owner; wallet history names known project wallets. */
export interface OperationListFilters {
  kind?: Operation["kind"];
  status?: OperationStatusFilter;
  scope?: import("@sdp/types/unified-transactions").ActivityScope;
  ownerAddress?: string;
  includeLegacy?: "true";
  walletId?: string;
  positionId?: string;
  /** Deposits into the strategy and withdrawals from its positions. */
  strategyId?: string;
  movementId?: string;
  operationIds?: readonly string[];
  allowedWalletIds?: readonly string[];
}

/** The current version's execution record; signed bytes and account binding are first-write-wins. */
export interface OperationAttempt {
  id: string;
  operationId: string;
  actionId: string;
  version: number;
  principal: MoneyPrincipal;
  buildRef: OperationReference | null;
  /** Verified owner-only bytes for an explicitly sponsored attempt. Never broadcast these. */
  embeddedSigning?: z.infer<typeof embeddedSigningSchema> | null;
  signedTransaction: string | null;
  signature: string | null;
  lastValidBlockHeight: string | null;
  executionLane: (typeof CUSTODY_EXECUTION_LANES)[number];
  executionRefusal: Operation["error"];
  dispatchStartedAt: string | null;
  executionRequestedAt: string | null;
  /** Audit admission is linked atomically with this action's queue request. */
  auditIntentId: string | null;
  observationOnly: boolean;
  proposalBinding: OperationProposalBinding | null;
  resourceRef: OperationReference | null;
}

/** Exact bytes already verified against the stored unsigned action. */
const ownerAuthorization = z.strictObject({
  stage: z.literal("owner_signed"),
  ownerSignedTransaction: z.string().min(1),
});
const embeddedSigningSchema = z.discriminatedUnion("stage", [
  ownerAuthorization,
  ownerAuthorization.extend({ stage: z.literal("sponsored") }),
]);
const authorizationSchema = z.discriminatedUnion("stage", [
  ownerAuthorization,
  z.strictObject({
    stage: z.literal("fully_signed"),
    signedTransaction: z.string(),
    signature: z.string(),
    lastValidBlockHeight: z.string(),
  }),
]);
export type OperationAuthorization = z.infer<typeof authorizationSchema>;

/** Internal identity and concurrency state never cross the public response boundary. */
export interface OperationRecord {
  operation: Operation;
  source: OperationSource;
  scope: OperationScope;
  principal: MoneyPrincipal;
  requestKey: string;
  fingerprint: string;
  claimToken: string | null;
  claimUntil: string | null;
  fence: number;
  actionPurpose: "execute" | "cancel";
  actionPrincipal: MoneyPrincipal;
}

/** A claim permits work only while the matching fence still owns its lease. */
export interface OperationClaim {
  operation: Operation;
  attempt: OperationAttempt;
  token: string;
  fence: number;
  /** Once dispatch may have started, a takeover may observe/retry exact bytes only. */
  recoveryRequired: boolean;
  purpose: "execute" | "cancel";
  /** True only for the durable first recovery claim of this accepted attempt. */
  firstExecutionClaim: boolean;
}

/** A validated, side-effect-free action ready for display. */
export interface PreparedOperationAction {
  nextAction: OperationNextAction;
  terms: OperationTerms;
  buildRef: OperationReference | null;
}

/** First-write-wins request input; preparation never initiates signing. */
export interface CreateOperationInput extends OperationScope {
  externalId?: string;
  intent: OperationIntent;
  source: OperationSource;
  principal: MoneyPrincipal;
  requestKey: string;
  fingerprint: string;
  prepared: PreparedOperationAction;
}

/** Authoritative domain evidence is required for terminal settlement projections. */
export interface OperationUpdate {
  status: OperationStatus;
  nextAction: OperationNextAction | null;
  resourceRef: OperationReference | null;
  error: Operation["error"];
}

/** The domain reconciler, never an API body, supplies resolved-attempt evidence. */
export type OperationReplacementEvidence =
  | { kind: "never_dispatched" }
  | { kind: "resolved_attempt"; resourceRef: OperationReference };

const operationTermsForWriteSchema = operationTermsSchema.extend({
  expiresAt: timestampInputSchema.nullable(),
});

// Separate optional fields from the strict terms JSON older revisions read.
function reviewTermsForWrite(input: OperationTerms) {
  const { terms: withSwap, details } = splitOperationQuote(
    operationTermsForWriteSchema.parse(input)
  );
  const { swap, payout, transactionSummary, ...terms } = withSwap;
  return { swap, payout, details, transactionSummary, terms };
}

/** The review columns kept beside the strict terms JSON, each bound to its action. */
function reviewColumns(
  actionId: string,
  version: number,
  review: ReturnType<typeof reviewTermsForWrite>
) {
  const bind = (key: "swap" | "payout" | "details") => {
    const value = review[key];
    return sqlJson(value === undefined ? null : { actionId, [key]: value });
  };
  const summary = review.transactionSummary;
  return [
    bind("swap"),
    bind("payout"),
    bind("details"),
    sqlJson(summary === undefined ? null : { actionId, version, summary }),
  ];
}

const payoutIntentSchema = z.strictObject({
  payoutMint: z.string(),
  payoutSlippageBps: z.number().int().optional(),
});

/**
 * Keep a withdrawal's payout swap fields out of the strict intent JSON older revisions read
 * (0318): the row stores them in `payout_intent`, and reads merge them back.
 */
function splitPayoutIntent(intent: OperationIntent) {
  if (intent.kind !== "earn.withdraw" || intent.payoutMint === undefined)
    return { stored: intent, payoutIntent: null };
  const { payoutMint, payoutSlippageBps, ...stored } = intent;
  return { stored, payoutIntent: payoutIntentSchema.parse({ payoutMint, payoutSlippageBps }) };
}

function mergedIntent(intent: OperationIntent, payout: z.infer<typeof payoutIntentSchema> | null) {
  return payout === null || intent.kind !== "earn.withdraw" ? intent : { ...intent, ...payout };
}

const operationNextActionForWriteSchema = operationNextActionSchema.transform((action) =>
  action.type === "sign_transaction"
    ? { ...action, expiresAt: normalizeNullableStoredTimestamp(action.expiresAt) }
    : action
);

// Canonicalize valid historical expiries before applying the public schema.
const storedOperationExpirySchema = z
  .string()
  .transform((value) => {
    const expiryMs = parseStoredTimestamp(value);
    return Number.isFinite(expiryMs) ? new Date(expiryMs).toISOString() : value;
  })
  .nullable()
  .pipe(operationTermsSchema.shape.expiresAt);

const storedOperationTermsSchema = operationTermsSchema.extend({
  expiresAt: storedOperationExpirySchema,
});

const storedSignActionExpirySchema = z.looseObject({
  type: z.literal("sign_transaction"),
  expiresAt: storedOperationExpirySchema,
});

const storedOperationNextActionSchema = z.preprocess((value) => {
  const action = storedSignActionExpirySchema.safeParse(value);
  return action.success ? action.data : value;
}, readableOperationNextActionSchema);

const rowSchema = z.object({
  id: z.string(),
  organization_id: z.string(),
  project_id: z.string(),
  environment: z.enum(SDP_ENVIRONMENTS),
  kind: z.enum(["earn.deposit", "earn.withdraw"]),
  status: z.enum(OPERATION_STATUSES),
  intent: operationIntentSchema,
  source: operationSourceSchema,
  principal: moneyPrincipalSchema,
  action_principal: moneyPrincipalSchema,
  request_key: z.string(),
  fingerprint: z.string(),
  action_id: z.string(),
  action_version: z.number(),
  action_purpose: z.enum(["execute", "cancel"]),
  next_action: storedOperationNextActionSchema.nullable(),
  terms: storedOperationTermsSchema,
  transaction_summary: z
    .strictObject({
      actionId: z.string(),
      version: z.number().int().positive(),
      summary: operationTransactionSummarySchema,
    })
    .nullable(),
  quote_details: z
    .strictObject({ actionId: z.string(), details: operationQuoteDetailsSchema })
    .nullable(),
  swap_terms: z.strictObject({ actionId: z.string(), swap: operationSwapTermsSchema }).nullable(),
  payout_intent: payoutIntentSchema.nullable(),
  sponsor_fees: z.boolean().nullable(),
  payout_terms: z
    .strictObject({ actionId: z.string(), payout: operationPayoutTermsSchema })
    .nullable(),
  build_ref: operationReferenceSchema.nullable(),
  resource_ref: operationReferenceSchema.nullable(),
  error: operationSchema.shape.error,
  cancel_requested_at: z.string().nullable(),
  claim_token: z.string().nullable(),
  claim_until: z.string().nullable(),
  fence: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
  has_submitted: z.boolean(),
  has_cancellable_async_execution: z.boolean(),
});
const attemptRowSchema = z.object({
  id: z.string(),
  operation_id: z.string(),
  action_id: z.string(),
  action_version: z.number(),
  principal: moneyPrincipalSchema,
  build_ref: operationReferenceSchema.nullable(),
  embedded_signing: embeddedSigningSchema.nullable(),
  signed_transaction: z.string().nullable(),
  signature: z.string().nullable(),
  last_valid_block_height: z.string().nullable(),
  execution_lane: z.enum(CUSTODY_EXECUTION_LANES),
  execution_refusal: operationSchema.shape.error,
  dispatch_started_at: z.string().nullable(),
  execution_requested_at: z.string().nullable(),
  audit_intent_id: z.string().nullable(),
  observation_only: z.boolean(),
  proposal_binding: operationProposalBindingSchema.nullable(),
  resource_ref: operationReferenceSchema.nullable(),
});
// Keep prepared SELECT and RETURNING result types stable during additive migrations.
const ATTEMPT_COLUMNS = `id, operation_id, action_id, action_version, principal, build_ref,
  signed_transaction, signature, last_valid_block_height, execution_lane, execution_refusal,
  dispatch_started_at, execution_requested_at, audit_intent_id, observation_only, proposal_binding, resource_ref,
  (SELECT jsonb_build_object('stage', auth.stage, 'ownerSignedTransaction', auth.owner_signed_transaction)
    FROM operation_attempt_owner_signatures auth
    WHERE auth.attempt_id = operation_attempts.id AND auth.status = 'active'
      AND auth.organization_id = operation_attempts.organization_id
      AND auth.project_id = operation_attempts.project_id
      AND auth.environment = operation_attempts.environment) AS embedded_signing`;
const OPERATION_COLUMNS = `id, organization_id, project_id, environment, kind, status,
  intent, source, principal, action_principal, request_key, fingerprint, action_id,
  action_version, action_purpose, next_action, terms, swap_terms, payout_terms, payout_intent, sponsor_fees, quote_details, transaction_summary, build_ref, resource_ref,
  error, cancel_requested_at, claim_token, fence, created_at, updated_at,
  sdp_format_timestamp(claim_until) AS claim_until,
  EXISTS (SELECT 1 FROM operation_attempts attempt
    WHERE attempt.operation_id = operations.id
      AND attempt.organization_id = operations.organization_id
      AND attempt.project_id = operations.project_id
      AND attempt.environment = operations.environment
      AND attempt.execution_requested_at IS NOT NULL) AS has_submitted,
  EXISTS (SELECT 1 FROM operation_attempts attempt JOIN custody_async_transactions execution
    ON execution.external_id = attempt.id AND execution.organization_id = attempt.organization_id
    AND execution.project_id = attempt.project_id AND execution.environment = attempt.environment
    WHERE attempt.operation_id = operations.id AND attempt.execution_lane = 'async'
      AND attempt.action_id = operations.action_id AND attempt.action_version = operations.action_version
      AND execution.status IN (${sqlLiteralList(CUSTODY_ASYNC_CANCELLABLE_STATUSES)})) AS has_cancellable_async_execution`;
/** A combined page must still enforce the custody allow-list on its wallet branch. */
function appendSourceFilters(input: OperationListFilters, filters: string[], values: unknown[]) {
  const wallet = "source ->> 'walletId'";
  if (input.ownerAddress !== undefined) {
    // Match owner-address history: one explicitly addressed owner,
    // exact project, and a proven address source. Never list an address book.
    const owner = "source ->> 'ownerAddress'";
    filters.push(`(${wallet} IS NULL AND ${owner} = ?)`);
    values.push(input.ownerAddress);
  } else {
    const customer = `(${wallet} IS NULL AND source ->> 'ownerAddress' IS NOT NULL)`;
    if (input.scope === "customers") {
      filters.push(customer);
    } else {
      const custody =
        input.allowedWalletIds === undefined
          ? `${wallet} IS NOT NULL`
          : `${wallet} = ANY(?::text[])`;
      if (input.allowedWalletIds !== undefined) values.push(input.allowedWalletIds);
      filters.push(input.scope === "all" ? `(${custody} OR ${customer})` : custody);
    }
  }
  if (input.walletId !== undefined) {
    filters.push(`${wallet} = ?`);
    values.push(input.walletId);
  }
}
const scopeSql = "organization_id = ? AND project_id = ? AND environment = ?";
const scopeValues = (scope: OperationScope) => [
  scope.organizationId,
  scope.projectId,
  scope.environment,
];

/** Inputs for reading a project's projected rolling deposit volume. */
export interface PartnerDepositVolumeInput extends OperationScope {
  mint: string;
  amount: string;
  windowSeconds: number;
}

const projectedVolume = z.object({ projected: z.string().refine(isDecimalString) });

// A separate lock statement lets the next read see the preceding writer's commit.
async function lockPartnerDepositAdmission(
  tx: DatabaseExecutor,
  scope: OperationScope,
  mint: string
): Promise<void> {
  await tx.queryOne(
    "SELECT pg_advisory_xact_lock(hashtext('sdp:earn-partner-deposit'), hashtext(?::text))",
    [JSON.stringify([...scopeValues(scope), mint])]
  );
}

// Every retained caller-signable preparation in the project counts until it ages out.
async function readProjectedPartnerDepositVolume(
  db: DatabaseExecutor,
  input: PartnerDepositVolumeInput
): Promise<string> {
  const row = await db.queryOne(
    `SELECT (COALESCE(SUM((intent #>> '{amount,value}')::numeric), 0) + ?::numeric)::text
       AS projected
     FROM operations
     WHERE ${scopeSql} AND kind = 'earn.deposit'
       AND principal ->> 'kind' = 'api_key'
       AND source ->> 'ownerAddress' IS NOT NULL AND intent #>> '{amount,mint}' = ?
       AND created_at > to_char(
         timezone('UTC', statement_timestamp() - make_interval(secs => ?::double precision)),
         'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
       )`,
    [input.amount, ...scopeValues(input), input.mint, input.windowSeconds]
  );
  return projectedVolume.parse(row).projected;
}

// A cancel can arrive during preflight, after the worker loaded its claim. Only a
// proven unsent execution may honor that request without a provider cancellation.
function updateAfterCancellation(
  change: OperationUpdate,
  cancelRequestedAt: string | null
): OperationUpdate {
  if (
    cancelRequestedAt !== null &&
    change.status === "failed" &&
    change.resourceRef?.kind === "custody.async_transaction" &&
    change.error?.code === "CUSTODY_NOT_SENT"
  )
    return { ...change, status: "cancelled", error: null };
  return change;
}

function actionAfterCancellation(
  action: OperationNextAction | null,
  cancelRequestedAt: string | null
): OperationNextAction | null {
  if (cancelRequestedAt !== null && action?.type === "sign_in_provider")
    return { type: "wait", reason: "Waiting for custody cancellation" };
  return action;
}

function parseRecord(value: unknown): OperationRecord {
  const row = rowSchema.parse(value);
  // A rollback image can refresh an action without writing the new column.
  const terms =
    row.quote_details?.actionId === row.action_id
      ? { ...row.terms, ...row.quote_details.details }
      : row.terms;
  const operation = operationSchema.parse({
    id: row.id,
    kind: row.kind,
    status: row.status,
    environment: row.environment,
    intent: mergedIntent(
      row.sponsor_fees ? { ...row.intent, sponsorFees: true } : row.intent,
      row.payout_intent
    ),
    actionId: row.action_id,
    version: row.action_version,
    nextAction: actionAfterCancellation(row.next_action, row.cancel_requested_at),
    terms: {
      ...terms,
      transactionSummary:
        row.transaction_summary?.actionId === row.action_id &&
        row.transaction_summary.version === row.action_version &&
        "walletId" in row.source &&
        row.transaction_summary.summary.walletId === row.source.walletId
          ? row.transaction_summary.summary
          : undefined,
      swap: row.swap_terms?.actionId === row.action_id ? row.swap_terms.swap : undefined,
      payout: row.payout_terms?.actionId === row.action_id ? row.payout_terms.payout : undefined,
    },
    buildRef: row.build_ref,
    resourceRef: row.resource_ref,
    canCancel:
      (row.has_cancellable_async_execution && row.cancel_requested_at === null) ||
      (row.status === "prepared" &&
        row.action_purpose === "execute" &&
        row.resource_ref === null &&
        !row.has_submitted &&
        (row.claim_until === null || Date.parse(row.claim_until) <= Date.now()) &&
        (("walletId" in row.source &&
          (row.next_action?.type === "submit" || row.next_action?.type === "refresh")) ||
          (row.kind === "earn.withdraw" &&
            row.build_ref?.kind === "earn.withdrawal_options" &&
            row.next_action?.type === "refresh" &&
            row.terms.selectedOptionId === undefined))),
    error: row.error,
    result: null,
    cancelRequestedAt: row.cancel_requested_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
  return {
    operation,
    source: row.source,
    scope: {
      organizationId: row.organization_id,
      projectId: row.project_id,
      environment: row.environment,
    },
    principal: row.principal,
    requestKey: row.request_key,
    fingerprint: row.fingerprint,
    claimToken: row.claim_token,
    claimUntil: row.claim_until,
    fence: row.fence,
    actionPurpose: row.action_purpose,
    actionPrincipal: row.action_principal,
  };
}
function parseAttempt(value: unknown): OperationAttempt {
  const row = attemptRowSchema.parse(value);
  return {
    id: row.id,
    operationId: row.operation_id,
    actionId: row.action_id,
    version: row.action_version,
    principal: row.principal,
    buildRef: row.build_ref,
    embeddedSigning: row.embedded_signing,
    signedTransaction: row.signed_transaction,
    signature: row.signature,
    lastValidBlockHeight: row.last_valid_block_height,
    executionLane: row.execution_lane,
    executionRefusal: row.execution_refusal,
    dispatchStartedAt: row.dispatch_started_at,
    executionRequestedAt: row.execution_requested_at,
    auditIntentId: row.audit_intent_id,
    observationOnly: row.observation_only,
    proposalBinding: row.proposal_binding,
    resourceRef: row.resource_ref,
  };
}
function assertCurrentAction(
  operation: Operation,
  action: { actionId: string; version: number }
): void {
  if (operation.actionId !== action.actionId || operation.version !== action.version)
    throw conflict("Operation action or terms version changed", {
      reason: "stale_operation_action",
    });
}
/** Execution was accepted or started, so the attempt is recovered rather than claimed anew. */
export function isAcceptedAttempt(attempt: OperationAttempt | null): attempt is OperationAttempt {
  return (
    attempt !== null &&
    (attempt.executionRequestedAt !== null || attempt.dispatchStartedAt !== null)
  );
}
/** Refuse an action that has nothing to run, such as a review a newer one superseded. */
export function assertExecutableAction({ nextAction }: Operation): void {
  if (nextAction?.type === "submit" || nextAction?.type === "sign_transaction") return;
  if (nextAction?.type === "refresh")
    throw conflict("Refresh this operation and review its new terms before submitting it", {
      reason: "stale_operation_action",
    });
  throw conflict("Operation is waiting for its advertised next action");
}
/** SDP never signed an unsubmitted custody build, so its address is free once its action ends. */
async function releaseCustodyBuild(
  tx: DatabaseExecutor,
  { source }: OperationRecord,
  buildRef: OperationReference | null
): Promise<void> {
  if ("walletId" in source && buildRef?.kind === "earn.queued_transaction")
    await releaseWalletBuildAddress(tx, buildRef.id);
}
function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sqlJson(value: unknown): string | null {
  return value === null ? null : JSON.stringify(value);
}

function assertReplacementEvidence(
  attempt: OperationAttempt | null,
  evidence: OperationReplacementEvidence
): void {
  const needsEvidence =
    attempt !== null && (attempt.dispatchStartedAt !== null || attempt.signedTransaction !== null);
  if (needsEvidence && evidence.kind !== "resolved_attempt")
    throw conflict("Operation attempt must be reconciled before refreshing");
  if (evidence.kind !== "resolved_attempt") return;
  const reference = operationReferenceSchema.parse(evidence.resourceRef);
  if (attempt === null || attempt.resourceRef === null || !sameJson(attempt.resourceRef, reference))
    throw conflict("Refresh evidence does not match the recorded attempt");
}

/** SQL coordination for operations; provider and RPC calls never run in its transactions. */
export function createOperationsRepository(db: DatabaseClient) {
  async function read(tx: DatabaseExecutor, scope: OperationScope, id: string, lock: boolean) {
    const row = await tx.queryOne(
      `SELECT ${OPERATION_COLUMNS} FROM operations WHERE id = ? AND ${scopeSql}${lock ? " FOR UPDATE" : ""}`,
      [id, ...scopeValues(scope)]
    );
    return row === null ? null : parseRecord(row);
  }
  async function requireRecord(
    tx: DatabaseExecutor,
    scope: OperationScope,
    id: string,
    lock: boolean
  ) {
    const row = await read(tx, scope, id, lock);
    if (row === null) throw notFound("Operation");
    return row;
  }
  async function requireClaim(tx: DatabaseExecutor, scope: OperationScope, claim: OperationClaim) {
    const row = await requireRecord(tx, scope, claim.operation.id, true);
    assertCurrentAction(row.operation, claim.operation);
    if (
      row.claimToken !== claim.token ||
      row.fence !== claim.fence ||
      row.claimUntil === null ||
      Date.parse(row.claimUntil) <= Date.now()
    )
      throw conflict("Operation execution lease changed", { reason: "stale_operation_claim" });
    return row;
  }
  async function currentAttempt(tx: DatabaseExecutor, scope: OperationScope, operation: Operation) {
    const row = await tx.queryOne(
      `SELECT ${ATTEMPT_COLUMNS} FROM operation_attempts WHERE operation_id = ? AND action_id = ? AND action_version = ? AND ${scopeSql}`,
      [operation.id, operation.actionId, operation.version, ...scopeValues(scope)]
    );
    return row === null ? null : parseAttempt(row);
  }
  /** Free the address of a build whose review was refused: no operation names it, so nothing else can. */
  async function releaseUnusedBuild(
    scope: OperationScope,
    id: string,
    buildRef: OperationReference | null
  ): Promise<void> {
    await db.transaction(async (tx) => {
      const row = await requireRecord(tx, scope, id, true);
      // The review was saved and only its answer was lost.
      if (row.operation.buildRef?.id === buildRef?.id) return;
      await releaseCustodyBuild(tx, row, buildRef);
    });
  }
  /** Whether a locked operation was submitted, or is being submitted now. */
  async function submissionOf(
    tx: DatabaseExecutor,
    scope: OperationScope,
    row: OperationRecord
  ): Promise<"accepted" | "in_progress" | null> {
    // Read after the lock so a preceding acceptance is visible even when our
    // lock statement began before that acceptance committed.
    const accepted = await tx.queryOne(
      `SELECT 1 FROM operation_attempts WHERE operation_id = ? AND ${scopeSql}
         AND execution_requested_at IS NOT NULL LIMIT 1`,
      [row.operation.id, ...scopeValues(scope)]
    );
    if (accepted !== null) return "accepted";
    return row.claimUntil !== null && Date.parse(row.claimUntil) > Date.now()
      ? "in_progress"
      : null;
  }
  async function assertUnsubmitted(
    tx: DatabaseExecutor,
    scope: OperationScope,
    row: OperationRecord
  ): Promise<void> {
    const submission = await submissionOf(tx, scope, row);
    if (submission === "accepted")
      throw conflict("Submitted operations cannot be changed; keep tracking the outcome", {
        reason: "operation_already_submitted",
      });
    if (submission === "in_progress")
      throw conflict("Operation submission is in progress", { reason: "operation_in_progress" });
  }
  async function wakeRecovery(
    tx: DatabaseExecutor,
    scope: OperationScope,
    id: string
  ): Promise<void> {
    await tx.execute(
      `UPDATE operations SET next_check_at = COALESCE(next_check_at, now()) WHERE id = ? AND ${scopeSql}`,
      [id, ...scopeValues(scope)]
    );
  }
  async function recordCancellationWithin(tx: DatabaseExecutor, scope: OperationScope, id: string) {
    const row = await tx.queryOne(
      `UPDATE operations SET cancel_requested_at = COALESCE(cancel_requested_at, sdp_iso_now()),
        next_check_at = now(), recovery_check_count = 0,
        next_action = CASE WHEN next_action ->> 'type' = 'sign_in_provider'
          THEN ?::jsonb ELSE next_action END, updated_at = sdp_iso_now()
       WHERE id = ? AND ${scopeSql}
         AND status NOT IN (${sqlLiteralList(TERMINAL_OPERATION_STATUSES)})
       RETURNING ${OPERATION_COLUMNS}`,
      [
        JSON.stringify({ type: "wait", reason: "Waiting for custody cancellation" }),
        id,
        ...scopeValues(scope),
      ]
    );
    if (row === null) return (await requireRecord(tx, scope, id, false)).operation;
    await wakeRecovery(tx, scope, id);
    await notifyChangeWithin(tx, {
      environment: scope.environment,
      projectId: scope.projectId,
      kind: "operation",
      id,
    });
    return parseRecord(row).operation;
  }

  async function writeSignedAttempt(
    tx: DatabaseExecutor,
    scope: OperationScope,
    attempt: OperationAttempt,
    signed: OperationAuthorization
  ): Promise<OperationAttempt> {
    if (signed.stage === "owner_signed") {
      // The parent operation is locked and the claim fenced by requireClaim.
      if (attempt.embeddedSigning != null) {
        if (attempt.embeddedSigning.ownerSignedTransaction !== signed.ownerSignedTransaction)
          throw conflict("Operation attempt already has a different owner signature");
        return attempt;
      }
      if (attempt.signedTransaction !== null || attempt.dispatchStartedAt !== null)
        throw conflict("Operation attempt already signed");
      const inserted = await tx.queryOne(
        `INSERT INTO operation_attempt_owner_signatures
           (attempt_id, organization_id, project_id, environment, stage, owner_signed_transaction)
         VALUES (?, ?, ?, ?, 'owner_signed', ?)
         ON CONFLICT (attempt_id) DO NOTHING RETURNING attempt_id`,
        [attempt.id, ...scopeValues(scope), signed.ownerSignedTransaction]
      );
      if (inserted === null) throw conflict("Operation owner authorization is no longer active");
      return { ...attempt, embeddedSigning: signed };
    }
    if (attempt.signedTransaction !== null) {
      if (
        attempt.signedTransaction !== signed.signedTransaction ||
        attempt.signature !== signed.signature ||
        attempt.lastValidBlockHeight !== signed.lastValidBlockHeight
      )
        throw conflict("Operation attempt already has different signed bytes");
      return attempt;
    }
    if (attempt.embeddedSigning != null) {
      const advanced = await tx.queryOne(
        `UPDATE operation_attempt_owner_signatures SET stage = 'sponsored'
         WHERE attempt_id = ? AND ${scopeSql} AND status = 'active' AND stage = 'owner_signed' RETURNING attempt_id`,
        [attempt.id, ...scopeValues(scope)]
      );
      if (advanced === null) throw conflict("Operation sponsorship changed");
    }
    const updated = await tx.queryOne(
      `UPDATE operation_attempts SET signed_transaction = ?, signature = ?, last_valid_block_height = ?
       WHERE id = ? AND ${scopeSql} RETURNING ${ATTEMPT_COLUMNS}`,
      [
        signed.signedTransaction,
        signed.signature,
        signed.lastValidBlockHeight,
        attempt.id,
        ...scopeValues(scope),
      ]
    );
    await wakeRecovery(tx, scope, attempt.operationId);
    return parseAttempt(updated);
  }
  async function leaseRecovery(
    tx: DatabaseExecutor,
    row: OperationRecord
  ): Promise<OperationClaim | null> {
    if (isTerminalOperationStatus(row.operation.status)) return null;
    const { scope } = row;
    const attempt = await currentAttempt(tx, scope, row.operation);
    if (
      attempt === null ||
      (attempt.executionRequestedAt === null &&
        attempt.dispatchStartedAt === null &&
        attempt.signedTransaction === null)
    )
      return null;
    const token = randomUUID();
    const changed = await tx.queryOne(
      `WITH leased AS (
        UPDATE operations SET claim_token = ?, claim_until = now() + (? * interval '1 second'), fence = fence + 1
        WHERE id = ? AND ${scopeSql} AND next_check_at <= now()
          AND (claim_until IS NULL OR claim_until <= now()) RETURNING ${OPERATION_COLUMNS}
      ), first_pickup AS (
        UPDATE operation_attempts SET first_execution_claimed_at = sdp_iso_now()
        WHERE id = ? AND operation_id IN (SELECT id FROM leased)
          AND first_execution_claimed_at IS NULL RETURNING id
      ) SELECT leased.*, EXISTS (SELECT 1 FROM first_pickup) AS first_execution_claim FROM leased`,
      [token, OPERATION_WORKER_LEASE_MS / 1000, row.operation.id, ...scopeValues(scope), attempt.id]
    );
    if (changed === null) return null;
    const current = parseRecord(changed);
    return {
      operation: current.operation,
      attempt,
      token,
      fence: current.fence,
      firstExecutionClaim: changed.first_execution_claim === true,
      purpose: current.actionPurpose,
      recoveryRequired:
        attempt.dispatchStartedAt !== null ||
        attempt.resourceRef !== null ||
        attempt.observationOnly ||
        (current.operation.cancelRequestedAt !== null && current.actionPurpose === "execute"),
    };
  }
  async function findByRequest(
    executor: DatabaseExecutor,
    scope: OperationScope,
    kind: Operation["kind"],
    requestKey: string
  ): Promise<OperationRecord | null> {
    const row = await executor.queryOne(
      `SELECT ${OPERATION_COLUMNS} FROM operations WHERE ${scopeSql} AND kind = ? AND request_key = ?`,
      [...scopeValues(scope), kind, requestKey]
    );
    return row === null ? null : parseRecord(row);
  }

  return {
    get: (scope: OperationScope, id: string) => read(db, scope, id, false),

    /**
     * The token each finalized deposit into each position was funded with, newest first, at
     * most `limitPerPosition` per position, in one query: the operation's `amount.mint`, or
     * null for a deposit no operation records (older routes, split swaps, discovered
     * holdings). Every position named appears in the map, with no deposits as []. Each
     * position reads only its own newest deposits, and movement, attempt and operation join
     * by key, so RLS never walks the project's history.
     */
    async readDepositFundingMintsByPosition(input: {
      organizationId: string;
      environment: SdpEnvironment;
      positionIds: readonly string[];
      limitPerPosition: number;
    }): Promise<Map<string, (string | null)[]>> {
      const byPosition = new Map(input.positionIds.map((id) => [id, [] as (string | null)[]]));
      if (byPosition.size === 0) return byPosition;
      const rows = await db.queryMany<{ position_id: string; mint: string | null }>(
        `SELECT position.id AS position_id, deposit.mint
           FROM unnest(?::text[]) AS position(id)
           CROSS JOIN LATERAL (
             SELECT operation.intent -> 'amount' ->> 'mint' AS mint,
                    sdp_try_parse_timestamp(movement.created_at) AS created_at,
                    movement.id
               FROM earn_movements movement
               LEFT JOIN operation_attempts attempt
                 ON attempt.id = movement.request_id
                AND attempt.organization_id = movement.organization_id
                AND attempt.project_id = movement.project_id
                AND attempt.environment = movement.environment
               LEFT JOIN operations operation
                 ON operation.id = attempt.operation_id
                AND operation.organization_id = attempt.organization_id
                AND operation.project_id = attempt.project_id
                AND operation.environment = attempt.environment
                AND operation.kind = 'earn.deposit'
              WHERE movement.organization_id = ? AND movement.environment = ?
                AND movement.position_id = position.id AND movement.direction = 'deposit'
                AND movement.status = 'finalized'
              ORDER BY sdp_try_parse_timestamp(movement.created_at) DESC, movement.id DESC
              LIMIT ?
           ) deposit
          ORDER BY position.id, deposit.created_at DESC, deposit.id DESC`,
        [[...byPosition.keys()], input.organizationId, input.environment, input.limitPerPosition]
      );
      for (const row of rows) byPosition.get(row.position_id)?.push(row.mint);
      return byPosition;
    },

    /** Read usage on the same connection as admission when a transaction is provided. */
    async readProjectedPartnerDepositVolume(
      input: PartnerDepositVolumeInput,
      transaction?: { executor: DatabaseExecutor; recoverReadFailure: boolean }
    ): Promise<string> {
      const executor = transaction?.executor ?? db;
      if (transaction?.recoverReadFailure !== true) {
        return readProjectedPartnerDepositVolume(executor, input);
      }

      // Roll back a failed read without aborting the insert or releasing the admission lock.
      await executor.execute("SAVEPOINT partner_deposit_volume_read");
      try {
        return await readProjectedPartnerDepositVolume(executor, input);
      } catch (error) {
        await executor.execute("ROLLBACK TO SAVEPOINT partner_deposit_volume_read");
        throw error;
      } finally {
        await executor.execute("RELEASE SAVEPOINT partner_deposit_volume_read");
      }
    },

    /** A transient error can keep an existing prompt only while the same approval remains open. */
    async approvalStillPending(
      scope: OperationScope,
      attemptId: string,
      providerId: string
    ): Promise<boolean> {
      const row = await db.queryOne(
        `SELECT 1 FROM custody_async_transactions
          WHERE ${scopeSql} AND external_id = ? AND provider_transaction_id = ?
            AND status = 'pending' AND approval_deadline > now() AND cancel_state = 'not_requested'`,
        [...scopeValues(scope), attemptId, providerId]
      );
      return row !== null;
    },

    /** The exact current action's attempt, without claiming or starting execution. */
    async getCurrentAttempt(scope: OperationScope, id: string): Promise<OperationAttempt | null> {
      const row = await requireRecord(db, scope, id, false);
      return currentAttempt(db, scope, row.operation);
    },

    findByRequest: (scope: OperationScope, kind: Operation["kind"], requestKey: string) =>
      findByRequest(db, scope, kind, requestKey),

    /** Recheck a configured deposit under lock after replay and before inserting. */
    async createOrReplay(
      input: CreateOperationInput,
      admit?: (tx: DatabaseExecutor) => Promise<void>
    ): Promise<{ record: OperationRecord; replayed: boolean }> {
      const intent = operationIntentSchema.parse(input.intent);
      const {
        stored: { sponsorFees, ...stored },
        payoutIntent,
      } = splitPayoutIntent(intent);
      const source = operationSourceSchema.parse(input.source);
      if (intent.kind === "earn.deposit" && !sameJson(source, intent.source))
        throw conflict("Deposit source does not match its authorized operation source");
      const principal = moneyPrincipalSchema.parse(input.principal);
      const nextAction = operationNextActionForWriteSchema.parse(input.prepared.nextAction);
      const review = reviewTermsForWrite(input.prepared.terms);
      const buildRef = operationReferenceSchema.nullable().parse(input.prepared.buildRef);
      // The caller checks the fingerprint (`answerFromRecord`).
      function replay(record: OperationRecord) {
        if (!sameJson(record.principal, principal) || !sameJson(record.source, source))
          throw conflict("Idempotency key already used with different operation input");
        return { record, replayed: true };
      }

      return db.transaction(async (tx) => {
        if (admit !== undefined) {
          if (intent.kind === "earn.deposit") {
            await lockPartnerDepositAdmission(tx, input, intent.amount.mint);
          }
          const prior = await findByRequest(tx, input, intent.kind, input.requestKey);
          if (prior !== null) return replay(prior);
          await admit(tx);
        }
        // Use the insert statement's clock so lock wait time never consumes the window.
        const insertedAt = `to_char(timezone('UTC', statement_timestamp()), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
        const actionId = `opa_${randomUUID()}`;
        const row = await tx.queryOne(
          `INSERT INTO operations (id, organization_id, project_id, environment, kind, status,
             intent, source, principal, action_principal, request_key, fingerprint, action_id, next_action, terms, swap_terms, payout_terms, quote_details, transaction_summary, build_ref, payout_intent, sponsor_fees, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'prepared', ?::jsonb, ?::jsonb, ?::jsonb, ?::jsonb, ?, ?, ?, ?::jsonb, ?::jsonb, ?::jsonb, ?::jsonb, ?::jsonb, ?::jsonb, ?::jsonb, ?::jsonb,
             ?, ${insertedAt}, ${insertedAt})
           ON CONFLICT ON CONSTRAINT operations_request_unique DO NOTHING RETURNING ${OPERATION_COLUMNS}`,
          [
            `op_${randomUUID()}`,
            ...scopeValues(input),
            intent.kind,
            JSON.stringify(stored),
            JSON.stringify(source),
            JSON.stringify(principal),
            JSON.stringify(principal),
            input.requestKey,
            input.fingerprint,
            actionId,
            JSON.stringify(nextAction),
            JSON.stringify(review.terms),
            ...reviewColumns(actionId, 1, review),
            sqlJson(buildRef),
            sqlJson(payoutIntent),
            sponsorFees === true ? true : null,
          ]
        );
        if (row !== null) {
          const record = parseRecord(row);
          await watchEarnCustomerRoute(tx, record);
          if (
            input.externalId !== undefined &&
            intent.kind === "earn.deposit" &&
            "ownerAddress" in source
          ) {
            const bound = await tx.queryOne(
              `INSERT INTO earn_customer_references AS ref
                (organization_id, project_id, environment, owner_address, external_id)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT (organization_id, project_id, environment, owner_address)
               DO UPDATE SET external_id = EXCLUDED.external_id
               WHERE ref.status='active' AND ref.external_id = EXCLUDED.external_id RETURNING owner_address`,
              [...scopeValues(input), source.ownerAddress, input.externalId]
            );
            if (!bound) throw conflict("This wallet already has a different externalId");
          }
          return { record, replayed: false };
        }
        const prior = await findByRequest(tx, input, intent.kind, input.requestKey);
        if (prior === null) throw internalError("Operation request disappeared during replay");
        return replay(prior);
      });
    },

    async list(
      scope: OperationScope,
      input: OperationListFilters & {
        limit: number;
        before: { createdAt: string; id: string } | null;
      }
    ) {
      const filters = [scopeSql];
      const values: unknown[] = scopeValues(scope);
      if (input.operationIds !== undefined) {
        filters.push("id = ANY(?::text[])");
        values.push(input.operationIds);
      }
      if (input.kind !== undefined) {
        filters.push("kind = ?");
        values.push(input.kind);
      }
      if (input.status === "active") {
        filters.push(`status NOT IN (${sqlLiteralList(TERMINAL_OPERATION_STATUSES)})`);
      } else if (input.status === "movement") {
        filters.push(`status NOT IN (${sqlLiteralList(NON_MOVEMENT_OPERATION_STATUSES)})`);
      } else if (input.status !== undefined) {
        filters.push("status = ?");
        values.push(input.status);
      }
      appendSourceFilters(input, filters, values);
      /**
       * The position an operation moves, as its intent, build, movement or provider request
       * names it, each row in the operation's own scope. `matches` tests a position id column;
       * `matchesBuild` tests a build, which for a discovered holding names a strategy instead.
       */
      const positionRoutes = (
        matches: (column: string) => string,
        matchesBuild: (build: string) => string = (build) => matches(`${build}.position_id`)
      ) => {
        const referenced = (alias: string, reference: "build_ref" | "resource_ref") =>
          `${alias}.id = operations.${reference} ->> 'id'
            AND ${alias}.organization_id = operations.organization_id
            AND ${alias}.project_id = operations.project_id
            AND ${alias}.environment = operations.environment`;
        return `(${matches("intent ->> 'positionId'")}
          OR EXISTS (SELECT 1 FROM earn_wallet_transactions build
            WHERE operations.build_ref ->> 'kind' = 'earn.strategy_transaction'
              AND ${referenced("build", "build_ref")} AND ${matchesBuild("build")})
          OR EXISTS (SELECT 1 FROM earn_wallet_withdrawal_request_transactions build
            WHERE operations.build_ref ->> 'kind' = 'earn.queued_transaction'
              AND ${referenced("build", "build_ref")} AND ${matchesBuild("build")})
          OR EXISTS (SELECT 1 FROM earn_movements movement
            WHERE operations.resource_ref ->> 'kind' = 'earn.movement'
              AND ${referenced("movement", "resource_ref")} AND ${matches("movement.position_id")})
          OR EXISTS (SELECT 1 FROM earn_vault_withdrawal_requests request
            WHERE operations.resource_ref ->> 'kind' = 'earn.withdrawal_request'
              AND ${referenced("request", "resource_ref")} AND ${matches("request.position_id")}))`;
      };
      if (input.positionId !== undefined) {
        filters.push(positionRoutes((column) => `${column} = ?`));
        values.push(...Array.from({ length: 5 }, () => input.positionId));
      }
      let strategyPositions: { sql: string; values: unknown[] } | null = null;
      if (input.strategyId !== undefined) {
        // The strategy's positions are read once. One without a recorded strategy matches by
        // instrument, as position reads name it. No project predicate: custody positions can
        // carry a null or sibling project stamp.
        strategyPositions = {
          sql: `WITH strategy_positions AS (SELECT position.id FROM earn_positions position
              LEFT JOIN earn_strategies strategy
                ON strategy.id = ? AND strategy.environment = position.environment
            WHERE position.organization_id = ? AND position.environment = ?
              AND (position.strategy_id = ? OR (position.strategy_id IS NULL
                AND strategy.provider = position.provider
                AND strategy.provider_reference = position.vault_address
                AND strategy.share_mint = position.share_mint
                AND strategy.deposit_mints @> jsonb_build_array(position.token_mint)))) `,
          values: [input.strategyId, scope.organizationId, scope.environment, input.strategyId],
        };
        const inStrategy = (column: string) => `${column} IN (SELECT id FROM strategy_positions)`;
        filters.push(`((kind = 'earn.deposit' AND intent ->> 'strategyId' = ?)
          OR (kind = 'earn.withdraw' AND ${positionRoutes(
            inStrategy,
            (build) => `(${inStrategy(`${build}.position_id`)} OR ${build}.strategy_id = ?)`
          )}))`);
        values.push(input.strategyId, input.strategyId, input.strategyId);
      }
      if (input.movementId !== undefined) {
        // RLS keeps `->>` (not leakproof) out of index conditions, so matching resource_ref
        // would walk the project's whole history. The attempt that submitted the movement, or
        // the one that created the provider request a queued payout settled, names the
        // operation by primary key instead.
        const movementScope = (alias: string) =>
          `${alias}.organization_id = movement.organization_id
            AND ${alias}.project_id = movement.project_id
            AND ${alias}.environment = movement.environment`;
        filters.push(`id = ANY(ARRAY(SELECT attempt.operation_id
          FROM earn_movements movement
          LEFT JOIN earn_vault_withdrawal_requests request
            ON request.id = movement.withdrawal_request_id AND ${movementScope("request")}
          JOIN operation_attempts attempt
            ON attempt.id IN (movement.request_id, request.client_request_id)
              AND ${movementScope("attempt")}
          WHERE movement.id = ? AND movement.organization_id = ?
            AND movement.project_id = ? AND movement.environment = ?))`);
        values.push(input.movementId, ...scopeValues(scope));
      }
      // Match legacy history at wire precision. Other feeds keep their indexed keyset.
      const clock = input.includeLegacy
        ? "date_trunc('milliseconds',sdp_parse_timestamp(created_at))"
        : "created_at";
      if (input.before !== null) {
        const boundary = input.includeLegacy ? "sdp_parse_timestamp(?)" : "?";
        filters.push(`(${clock}, id) < (${boundary}, ?)`);
        values.push(input.before.createdAt, input.before.id);
      }
      values.push(input.limit);
      const rows = await db.queryMany(
        `${strategyPositions?.sql ?? ""}SELECT ${OPERATION_COLUMNS} FROM operations WHERE ${filters.join(" AND ")} ORDER BY ${clock} DESC, id DESC LIMIT ?`,
        [...(strategyPositions?.values ?? []), ...values]
      );
      return rows.map(parseRecord);
    },

    async claimAction(
      scope: OperationScope,
      id: string,
      action: { actionId: string; version: number },
      leaseSeconds = 60,
      allowCancelledSignedRecovery = false
    ): Promise<OperationClaim> {
      if (!Number.isInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 300)
        throw new Error("Operation execution lease must be between 1 and 300 seconds");
      return db.transaction(async (tx) => {
        const row = await requireRecord(tx, scope, id, true);
        assertCurrentAction(row.operation, action);
        if (isTerminalOperationStatus(row.operation.status))
          throw conflict("Operation is already terminal");
        if (row.claimUntil !== null && Date.parse(row.claimUntil) > Date.now())
          throw conflict("Operation action is already in progress", {
            reason: "operation_in_progress",
          });
        let attempt = await currentAttempt(tx, scope, row.operation);
        const signedCancellationRecovery =
          allowCancelledSignedRecovery && row.operation.nextAction?.type === "sign_transaction";
        if (
          row.operation.cancelRequestedAt !== null &&
          row.actionPurpose === "execute" &&
          attempt?.dispatchStartedAt == null &&
          !signedCancellationRecovery
        )
          throw conflict("Operation cancellation was requested");
        // A refused submit leaves its attempt behind, and the review can be superseded after it.
        if (!isAcceptedAttempt(attempt)) assertExecutableAction(row.operation);
        if (attempt === null) {
          const created = await tx.queryOne(
            `INSERT INTO operation_attempts (id, operation_id, organization_id, project_id, environment, action_id, action_version, build_ref, principal)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb) RETURNING ${ATTEMPT_COLUMNS}`,
            [
              `opat_${randomUUID()}`,
              id,
              ...scopeValues(scope),
              action.actionId,
              action.version,
              sqlJson(row.operation.buildRef),
              JSON.stringify(row.actionPrincipal),
            ]
          );
          attempt = parseAttempt(created);
        }
        const token = randomUUID();
        const claimed = await tx.queryOne(
          `UPDATE operations SET claim_token = ?, claim_until = now() + make_interval(secs => ?),
             fence = fence + 1 WHERE id = ? AND ${scopeSql} RETURNING ${OPERATION_COLUMNS}`,
          [token, leaseSeconds, id, ...scopeValues(scope)]
        );
        const record = parseRecord(claimed);
        return {
          operation: record.operation,
          attempt,
          token,
          fence: record.fence,
          purpose: record.actionPurpose,
          firstExecutionClaim: false,
          recoveryRequired:
            attempt.dispatchStartedAt !== null ||
            attempt.resourceRef !== null ||
            (row.operation.cancelRequestedAt !== null && signedCancellationRecovery),
        };
      });
    },

    async getAttempt(scope: OperationScope, id: string): Promise<OperationAttempt | null> {
      const record = await requireRecord(db, scope, id, false);
      return currentAttempt(db, scope, record.operation);
    },

    /** Competing workers skip leased or locked rows and claim only work ready to start. */
    async claimNextRecovery(
      environment: SdpEnvironment
    ): Promise<{ scope: OperationScope; claim: OperationClaim } | null> {
      return db.transaction(async (tx) => {
        const found = await tx.queryOne(
          `SELECT ${OPERATION_COLUMNS} FROM operations
           WHERE environment = ? AND status NOT IN (${sqlLiteralList(TERMINAL_OPERATION_STATUSES)})
             AND next_check_at <= now() AND (claim_until IS NULL OR claim_until <= now())
             AND EXISTS (SELECT 1 FROM operation_attempts attempt
               WHERE attempt.operation_id = operations.id
                 AND attempt.organization_id = operations.organization_id
                 AND attempt.project_id = operations.project_id
                 AND attempt.environment = operations.environment
                 AND attempt.action_id = operations.action_id
                 AND attempt.action_version = operations.action_version
                 AND (attempt.execution_requested_at IS NOT NULL OR attempt.dispatch_started_at IS NOT NULL OR attempt.signed_transaction IS NOT NULL))
           ORDER BY next_check_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
          [environment]
        );
        if (found === null) return null;
        const row = parseRecord(found);
        const claim = await leaseRecovery(tx, row);
        return claim === null ? null : { scope: row.scope, claim };
      });
    },

    /** Lock only the current, unhanded async attempt for operator resolution.
     * Call within the system audit transaction, before the execution version CAS.
     */
    async claimCustodyResolution(
      scope: OperationScope,
      operationId: string,
      attemptId: string,
      executionId: string,
      walletId: string
    ): Promise<OperationClaim> {
      const record = await requireRecord(db, scope, operationId, true);
      const attempt = await currentAttempt(db, scope, record.operation);
      const { operation, source } = record;
      if (
        !("walletId" in source) ||
        source.walletId !== walletId ||
        attempt?.id !== attemptId ||
        attempt.executionLane !== "async" ||
        !attempt.observationOnly ||
        attempt.executionRequestedAt === null ||
        attempt.signedTransaction !== null ||
        attempt.buildRef === null ||
        !sameJson(attempt.buildRef, operation.buildRef)
      )
        throw conflict("Resolution does not match this accepted custody attempt");

      // The earlier release ended disputed receipts as failed before the domain
      // acquired them. Only that exact custody refusal can re-enter observation.
      const priorRefusal =
        operation.status === "failed" &&
        operation.error?.code === "CUSTODY_EXECUTION_REFUSED" &&
        operation.resourceRef?.kind === "custody.async_transaction" &&
        operation.resourceRef.id === executionId &&
        sameJson(attempt.resourceRef, operation.resourceRef);
      if (priorRefusal) {
        const disputed = await db.queryOne(
          `SELECT 1 FROM custody_async_transactions
          WHERE ${scopeSql} AND id = ? AND external_id = ? AND status = 'completed' AND verification_status = 'refused'`,
          [...scopeValues(scope), executionId, attemptId]
        );
        if (disputed === null) throw conflict("Execution is no longer disputed");
        await db.execute(
          `UPDATE operation_attempts SET resource_ref = NULL WHERE id = ? AND ${scopeSql}`,
          [attemptId, ...scopeValues(scope)]
        );
      } else if (
        isTerminalOperationStatus(operation.status) ||
        operation.resourceRef !== null ||
        attempt.resourceRef !== null
      ) {
        throw conflict("Custody execution was already handed off or closed");
      }
      const updated = await db.queryOne(
        `UPDATE operations SET next_check_at = now(), recovery_check_count = 0,
          status = CASE WHEN status = 'failed' THEN 'settling' ELSE status END,
          resource_ref = NULL WHERE id = ? AND ${scopeSql}
          AND (claim_until IS NULL OR claim_until <= now()) RETURNING ${OPERATION_COLUMNS}`,
        [operationId, ...scopeValues(scope)]
      );
      if (updated === null) throw conflict("Another worker holds this operation");
      const claim = await leaseRecovery(db, parseRecord(updated));
      if (claim === null) throw conflict("Custody attempt is not recoverable");
      return claim;
    },

    /** Lease a previously requested execution or recover its retained effects; never create an attempt. */
    async claimRecovery(scope: OperationScope, id: string): Promise<OperationClaim | null> {
      return db.transaction(async (tx) =>
        leaseRecovery(tx, await requireRecord(tx, scope, id, true))
      );
    },

    /** Server-held unsigned builds cannot broadcast independently. */
    async cancelUndispatched(scope: OperationScope, id: string): Promise<Operation | null> {
      return db.transaction(async (tx) => {
        const row = await requireRecord(tx, scope, id, true);
        if (isTerminalOperationStatus(row.operation.status)) return row.operation;
        if (row.operation.cancelRequestedAt === null) return null;
        const attempt = await currentAttempt(tx, scope, row.operation);
        const definitelyNotSent =
          attempt !== null &&
          attempt.signedTransaction === null &&
          row.operation.resourceRef?.kind === "custody.proposal_not_sent" &&
          row.operation.resourceRef.id === attempt.id &&
          sameJson(attempt.resourceRef, row.operation.resourceRef);
        const localUnsigned =
          row.actionPurpose === "execute" &&
          "walletId" in row.source &&
          row.operation.resourceRef === null &&
          (attempt === null ||
            (attempt.signedTransaction === null && attempt.dispatchStartedAt === null));
        if (!definitelyNotSent && !localUnsigned) return null;
        if (
          !definitelyNotSent &&
          attempt !== null &&
          (attempt.dispatchStartedAt !== null || attempt.signedTransaction !== null)
        )
          return null;
        const reference = definitelyNotSent
          ? row.operation.resourceRef
          : { kind: "operation.preparation", id: row.operation.buildRef?.id ?? id };
        const changed = await tx.queryOne(
          `UPDATE operations SET status = 'cancelled', next_action = NULL, cancel_requested_at = COALESCE(cancel_requested_at, sdp_iso_now()),
           resource_ref = ?::jsonb, claim_token = NULL, claim_until = NULL, updated_at = sdp_iso_now()
           WHERE id = ? AND ${scopeSql} RETURNING ${OPERATION_COLUMNS}`,
          [JSON.stringify(reference), id, ...scopeValues(scope)]
        );
        return parseRecord(changed).operation;
      });
    },

    async recordProposalBinding(
      scope: OperationScope,
      claim: OperationClaim,
      input: OperationProposalBinding
    ): Promise<OperationAttempt> {
      const binding = operationProposalBindingSchema.parse(input);
      if (binding.externalId !== claim.attempt.id)
        throw conflict("Proposal external identity must match its durable attempt");
      return db.transaction(async (tx) => {
        const row = await requireClaim(tx, scope, claim);
        const attempt = await currentAttempt(tx, scope, row.operation);
        if (attempt === null) throw internalError("Operation attempt is missing");
        if (attempt.proposalBinding !== null) {
          if (!sameJson(attempt.proposalBinding, binding))
            throw conflict("Operation proposal binding changed");
          return attempt;
        }
        if (attempt.dispatchStartedAt !== null)
          throw conflict("Cannot change a dispatched operation attempt");
        const updated = await tx.queryOne(
          `UPDATE operation_attempts SET proposal_binding = ?::jsonb WHERE id = ? AND ${scopeSql} RETURNING ${ATTEMPT_COLUMNS}`,
          [JSON.stringify(binding), attempt.id, ...scopeValues(scope)]
        );
        return parseAttempt(updated);
      });
    },

    async recordSignedAttempt(
      scope: OperationScope,
      claim: OperationClaim,
      signed: { signedTransaction: string; signature: string; lastValidBlockHeight: string }
    ): Promise<OperationAttempt> {
      return db.transaction(async (tx) => {
        const row = await requireClaim(tx, scope, claim);
        const attempt = await currentAttempt(tx, scope, row.operation);
        if (attempt === null) throw internalError("Operation attempt is missing");
        return writeSignedAttempt(tx, scope, attempt, { ...signed, stage: "fully_signed" });
      });
    },

    /** Link audit admission and queue acceptance in the audit ledger's transaction. */
    async requestExecutionWithin(
      tx: DatabaseExecutor,
      scope: OperationScope,
      claim: OperationClaim,
      auditIntentId: string,
      signed?: OperationAuthorization
    ): Promise<boolean> {
      const row = await requireClaim(tx, scope, claim);
      const attempt = await currentAttempt(tx, scope, row.operation);
      if (attempt === null) throw internalError("Operation attempt is missing");
      if (signed !== undefined) await writeSignedAttempt(tx, scope, attempt, signed);
      if (attempt.auditIntentId !== null) return false;
      if (
        row.operation.cancelRequestedAt !== null &&
        row.actionPurpose === "execute" &&
        !attempt.observationOnly
      )
        throw conflict("Operation cancellation was requested");
      await tx.execute(
        `UPDATE operation_attempts SET audit_intent_id = ?,
           execution_requested_at = COALESCE(execution_requested_at, sdp_iso_now())
         WHERE id = ? AND ${scopeSql}`,
        [auditIntentId, attempt.id, ...scopeValues(scope)]
      );
      await acceptQueuedWithdrawalWithin(
        tx,
        scope,
        attempt,
        signed?.stage === "fully_signed" ? signed.signature : null
      );
      await wakeRecovery(tx, scope, claim.operation.id);
      return true;
    },

    /** Queue explicit authorization durably; no signing or broadcast happens here. */
    async requestExecution(
      scope: OperationScope,
      claim: OperationClaim,
      signed?: OperationAuthorization
    ): Promise<OperationAttempt> {
      return db.transaction(async (tx) => {
        const row = await requireClaim(tx, scope, claim);
        const attempt = await currentAttempt(tx, scope, row.operation);
        if (attempt === null) throw internalError("Operation attempt is missing");
        if (signed !== undefined) await writeSignedAttempt(tx, scope, attempt, signed);
        if (
          row.operation.cancelRequestedAt !== null &&
          row.actionPurpose === "execute" &&
          !attempt.observationOnly
        )
          throw conflict("Operation cancellation was requested");
        const updated = await tx.queryOne(
          `UPDATE operation_attempts SET execution_requested_at = COALESCE(execution_requested_at, sdp_iso_now())
           WHERE id = ? AND ${scopeSql} RETURNING ${ATTEMPT_COLUMNS}`,
          [attempt.id, ...scopeValues(scope)]
        );
        await acceptQueuedWithdrawalWithin(
          tx,
          scope,
          attempt,
          signed?.stage === "fully_signed" ? signed.signature : null
        );
        await wakeRecovery(tx, scope, claim.operation.id);
        return parseAttempt(updated);
      });
    },

    /** Irreversible across process restarts, including before a first signature observation. */
    async restrictToObservation(
      scope: OperationScope,
      claim: OperationClaim,
      refusal?: NonNullable<Operation["error"]>
    ): Promise<OperationAttempt> {
      return db.transaction(async (tx) => {
        const row = await requireClaim(tx, scope, claim);
        const attempt = await currentAttempt(tx, scope, row.operation);
        if (attempt === null) throw internalError("Operation attempt is missing");
        const error = operationSchema.shape.error.parse(refusal ?? null);
        const updated = await tx.queryOne(
          `UPDATE operation_attempts SET observation_only = TRUE,
            execution_refusal = CASE WHEN execution_lane = 'async'
              THEN COALESCE(execution_refusal, ?::jsonb) ELSE execution_refusal END
           WHERE id = ? AND ${scopeSql} RETURNING ${ATTEMPT_COLUMNS}`,
          [sqlJson(error), attempt.id, ...scopeValues(scope)]
        );
        if (error !== null) {
          // Only an owner's explicit cancellation sets cancel_requested_at.
          // A revoked approval must disappear even if the next provider read fails.
          await tx.execute(
            `UPDATE operations SET error=?::jsonb, updated_at=sdp_iso_now(),
              next_action = CASE WHEN ? = 'async' AND next_action ->> 'type' = 'sign_in_provider'
                THEN ?::jsonb ELSE next_action END
            WHERE id=? AND ${scopeSql}`,
            [
              JSON.stringify(error),
              attempt.executionLane,
              JSON.stringify({ type: "wait", reason: "Waiting for custody cancellation" }),
              claim.operation.id,
              ...scopeValues(scope),
            ]
          );
        }
        return parseAttempt(updated);
      });
    },

    /** A false result means observe the existing attempt; it never permits another proposal. */
    async markDispatchStarted(scope: OperationScope, claim: OperationClaim): Promise<boolean> {
      return db.transaction(async (tx) => {
        const row = await requireClaim(tx, scope, claim);
        if (row.operation.cancelRequestedAt !== null && row.actionPurpose === "execute")
          throw conflict("Operation cancellation was requested");
        const attempt = await currentAttempt(tx, scope, row.operation);
        if (attempt === null) throw internalError("Operation attempt is missing");
        if (attempt.observationOnly) throw conflict("Operation attempt permits observation only");
        if (attempt.dispatchStartedAt !== null) return false;
        if (attempt.signedTransaction === null && attempt.proposalBinding === null)
          throw conflict("Persist signed bytes or a proposal binding before dispatch");
        await wakeRecovery(tx, scope, claim.operation.id);
        return (
          (await tx.execute(
            `UPDATE operation_attempts SET dispatch_started_at = sdp_iso_now() WHERE id = ? AND ${scopeSql} AND dispatch_started_at IS NULL`,
            [attempt.id, ...scopeValues(scope)]
          )) === 1
        );
      });
    },

    /** Check the current operation lease and cancellation in the same transaction as dispatch. */
    async assertAsyncDispatchAllowed(
      tx: DatabaseExecutor,
      scope: OperationScope,
      claim: OperationClaim
    ): Promise<void> {
      const { operation } = await requireClaim(tx, scope, claim);
      if (operation.cancelRequestedAt !== null)
        throw conflict("Custody execution was cancelled before dispatch");
      const attempt = await currentAttempt(tx, scope, operation);
      if (attempt === null || attempt.executionRefusal !== null)
        throw conflict("Custody execution is no longer authorized");
    },

    /** The first reservation atomically assigns the async lane. A second one must roll back. */
    async markAsyncDispatchStarted(
      scope: OperationScope,
      claim: OperationClaim,
      tx: DatabaseExecutor
    ): Promise<boolean> {
      const row = await requireClaim(tx, scope, claim);
      const attempt = await currentAttempt(tx, scope, row.operation);
      if (attempt === null) throw internalError("Operation attempt is missing");
      if (attempt.executionLane === "async") return false;
      if (row.operation.cancelRequestedAt !== null && row.actionPurpose === "execute")
        throw conflict("Operation cancellation was requested");
      if (attempt.observationOnly) throw conflict("Operation attempt permits observation only");
      if (attempt.dispatchStartedAt !== null) return false;
      if (attempt.signedTransaction !== null || attempt.proposalBinding !== null)
        throw conflict("A bound or signed attempt has no async execution to start");
      await wakeRecovery(tx, scope, claim.operation.id);
      return (
        (await tx.execute(
          `UPDATE operation_attempts SET execution_lane = 'async', observation_only = TRUE, dispatch_started_at = sdp_iso_now() WHERE id = ? AND ${scopeSql} AND execution_lane = 'sync' AND dispatch_started_at IS NULL AND proposal_binding IS NULL AND signed_transaction IS NULL`,
          [attempt.id, ...scopeValues(scope)]
        )) === 1
      );
    },

    async transition(
      scope: OperationScope,
      claim: OperationClaim,
      change: OperationUpdate,
      onTerminalWithin?: (tx: DatabaseExecutor) => Promise<void>
    ): Promise<Operation> {
      return db.transaction(async (tx) => {
        const row = await requireClaim(tx, scope, claim);
        const before = row.operation;
        const update = updateAfterCancellation(change, before.cancelRequestedAt);
        const legal: readonly string[] = OPERATION_TRANSITIONS[before.status];
        if (before.status !== update.status && !legal.includes(update.status))
          throw conflict("Operation cannot make this status transition");
        if (isTerminalOperationStatus(before.status))
          throw conflict("Terminal operation cannot change");
        if (
          operationTransitionRequiresResourceReference(update.status) &&
          update.resourceRef === null
        )
          throw conflict("Terminal settlement requires an authoritative resource reference");
        if (before.resourceRef !== null && !sameJson(before.resourceRef, update.resourceRef))
          throw conflict("Operation settlement resource changed");
        const nextAction = isTerminalOperationStatus(update.status)
          ? null
          : operationNextActionForWriteSchema
              .nullable()
              .parse(actionAfterCancellation(update.nextAction, before.cancelRequestedAt));
        const resourceRef = operationReferenceSchema.nullable().parse(update.resourceRef);
        const error = operationSchema.shape.error.parse(update.error);
        const changed = await tx.queryOne(
          `UPDATE operations SET status = ?, next_action = ?::jsonb, resource_ref = ?::jsonb,
             error = ?::jsonb, updated_at = sdp_iso_now() WHERE id = ? AND ${scopeSql}
             AND status = ? AND claim_token = ? AND fence = ? RETURNING ${OPERATION_COLUMNS}`,
          [
            update.status,
            sqlJson(nextAction),
            sqlJson(resourceRef),
            sqlJson(error),
            before.id,
            ...scopeValues(scope),
            before.status,
            claim.token,
            claim.fence,
          ]
        );
        if (changed === null) throw conflict("Operation changed during transition");
        if (resourceRef !== null)
          await tx.execute(
            `UPDATE operation_attempts SET resource_ref = ?::jsonb WHERE id = ? AND ${scopeSql}`,
            [JSON.stringify(resourceRef), claim.attempt.id, ...scopeValues(scope)]
          );
        if (isTerminalOperationStatus(update.status)) {
          await releaseCurrentRedemptionReleaseWithin(tx, scope, claim.attempt);
          await onTerminalWithin?.(tx);
        }
        // Open pages re-read the operation on commit instead of on their next poll.
        await notifyChangeWithin(tx, {
          environment: scope.environment,
          projectId: scope.projectId,
          kind: "operation",
          id: before.id,
        });
        return parseRecord(changed).operation;
      });
    },

    /** Cancellation records intent; no acknowledgement is projected as a terminal outcome. */
    async requestCancellation(scope: OperationScope, id: string): Promise<Operation> {
      return db.transaction((tx) => recordCancellationWithin(tx, scope, id));
    },

    /**
     * Send an unsubmitted custody review back to `refresh`, so a newer one can use the address its
     * build reserves. Submit takes the same row lock, so an operation accepted or claimed first
     * keeps its build and this answers false.
     */
    async supersedeBuildWithin(
      tx: DatabaseExecutor,
      scope: OperationScope,
      buildId: string
    ): Promise<boolean> {
      // Row security keeps an id stored in JSON off every index, so this walks the project's open
      // operations: 10 ms for ten thousand.
      const found = await tx.queryOne(
        `SELECT ${OPERATION_COLUMNS} FROM operations
         WHERE ${scopeSql} AND kind = 'earn.withdraw' AND status = 'prepared'
           AND build_ref ->> 'kind' = 'earn.queued_transaction' AND build_ref ->> 'id' = ?
         LIMIT 1 FOR UPDATE`,
        [...scopeValues(scope), buildId]
      );
      const row = found === null ? null : parseRecord(found);
      if (row?.operation.nextAction?.type !== "submit") return false;
      if ((await submissionOf(tx, scope, row)) !== null) return false;
      const attempt = await currentAttempt(tx, scope, row.operation);
      if (attempt?.dispatchStartedAt != null || attempt?.signedTransaction != null) return false;
      await tx.execute(
        `UPDATE operations SET next_action = ?::jsonb, claim_token = NULL, claim_until = NULL,
           updated_at = sdp_iso_now() WHERE id = ? AND ${scopeSql}`,
        [JSON.stringify({ type: "refresh" }), row.operation.id, ...scopeValues(scope)]
      );
      return true;
    },

    /** The operation lock serializes pre-submit cancellation with durable acceptance. */
    async cancelPreparation(scope: OperationScope, id: string): Promise<Operation> {
      return db.transaction(async (tx) => {
        const row = await requireRecord(tx, scope, id, true);
        const attempt = await currentAttempt(tx, scope, row.operation);
        if (attempt?.executionLane === "async" && row.operation.cancelRequestedAt !== null)
          return row.operation;
        if (attempt?.executionLane === "async" && row.operation.canCancel) {
          return recordCancellationWithin(tx, scope, id);
        }
        await assertUnsubmitted(tx, scope, row);
        if (row.operation.status === "cancelled") return row.operation;
        if (row.operation.nextAction?.type === "sign_transaction")
          throw conflict("An exposed wallet transaction cannot be revoked by SDP", {
            reason: "wallet_transaction_outcome_unknown",
          });
        if (!row.operation.canCancel)
          throw conflict("Operation has no cancellable preparation", {
            reason: "operation_not_cancellable",
          });
        await releaseCustodyBuild(tx, row, row.operation.buildRef);
        const changed = await tx.queryOne(
          `UPDATE operations SET status = 'cancelled', next_action = NULL,
             cancel_requested_at = COALESCE(cancel_requested_at, sdp_iso_now()),
             resource_ref = ?::jsonb, claim_token = NULL, claim_until = NULL,
             updated_at = sdp_iso_now() WHERE id = ? AND ${scopeSql} RETURNING ${OPERATION_COLUMNS}`,
          [
            JSON.stringify({ kind: "operation.preparation", id: row.operation.buildRef?.id ?? id }),
            id,
            ...scopeValues(scope),
          ]
        );
        return parseRecord(changed).operation;
      });
    },

    /** Refuse accepted or exposed actions before making another provider build. */
    async requireRefreshablePreparation(
      scope: OperationScope,
      id: string,
      action: { actionId: string; version: number }
    ): Promise<void> {
      await db.transaction(async (tx) => {
        const row = await requireRecord(tx, scope, id, true);
        await assertUnsubmitted(tx, scope, row);
        assertCurrentAction(row.operation, action);
        if (isTerminalOperationStatus(row.operation.status))
          throw conflict("Terminal operation cannot be refreshed");
        if (row.operation.cancelRequestedAt !== null)
          throw conflict("Operation cancellation was requested");
        if (row.operation.nextAction?.type === "sign_transaction")
          throw conflict("The exposed wallet transaction must be reconciled before refreshing", {
            reason: "wallet_transaction_outcome_unknown",
          });
      });
    },

    /** Only an unsigned, undispatched action can be replaced without domain evidence. */
    async replacePreparedAction(
      scope: OperationScope,
      id: string,
      action: { actionId: string; version: number },
      prepared: PreparedOperationAction,
      evidence: OperationReplacementEvidence,
      purpose: "execute" | "cancel" = "execute",
      actionPrincipal?: MoneyPrincipal
    ): Promise<Operation> {
      const nextAction = operationNextActionForWriteSchema.parse(prepared.nextAction);
      const review = reviewTermsForWrite(prepared.terms);
      const buildRef = operationReferenceSchema.nullable().parse(prepared.buildRef);
      const replaceWithin = async (tx: DatabaseExecutor) => {
        const row = await requireRecord(tx, scope, id, true);
        await assertUnsubmitted(tx, scope, row);
        if (purpose === "cancel" && actionPrincipal === undefined)
          throw internalError("Cancellation action requires its authenticated principal");
        const principal =
          actionPrincipal === undefined
            ? row.actionPrincipal
            : moneyPrincipalSchema.parse(actionPrincipal);
        assertCurrentAction(row.operation, action);
        if (isTerminalOperationStatus(row.operation.status))
          throw conflict("Terminal operation cannot be refreshed");
        if (row.claimUntil !== null && Date.parse(row.claimUntil) > Date.now())
          throw conflict("Operation execution is in progress");
        if (row.operation.cancelRequestedAt !== null && purpose === "execute")
          throw conflict("Operation cancellation was requested");
        const attempt = await currentAttempt(tx, scope, row.operation);
        assertReplacementEvidence(attempt, evidence);
        if (row.operation.version >= 2_147_483_647)
          throw conflict("Operation action version is exhausted");
        if (evidence.kind === "never_dispatched")
          await releaseCustodyBuild(tx, row, row.operation.buildRef);
        const actionId = `opa_${randomUUID()}`;
        const updated = await tx.queryOne(
          `UPDATE operations SET action_id = ?, action_version = action_version + 1, action_purpose = ?,
             status = 'prepared', next_action = ?::jsonb, terms = ?::jsonb, swap_terms = ?::jsonb,
             payout_terms = ?::jsonb, quote_details = ?::jsonb, transaction_summary = ?::jsonb, build_ref = ?::jsonb,
             action_principal = ?::jsonb, resource_ref = NULL, error = NULL,
             claim_token = NULL, claim_until = NULL, updated_at = sdp_iso_now()
           WHERE id = ? AND ${scopeSql} AND action_id = ? AND action_version = ? RETURNING ${OPERATION_COLUMNS}`,
          [
            actionId,
            purpose,
            JSON.stringify(nextAction),
            JSON.stringify(review.terms),
            ...reviewColumns(actionId, row.operation.version + 1, review),
            sqlJson(buildRef),
            JSON.stringify(principal),
            id,
            ...scopeValues(scope),
            action.actionId,
            action.version,
          ]
        );
        if (updated === null) throw conflict("Operation changed during refresh");
        const record = parseRecord(updated);
        await watchEarnCustomerRoute(tx, record);
        return record.operation;
      };
      try {
        return await db.transaction(replaceWithin);
      } catch (refusal) {
        await releaseUnusedBuild(scope, id, buildRef);
        throw refusal;
      }
    },

    /** Stable pending work backs off; progress restarts prompt observation without changing money state. */
    async releaseRecovery(scope: OperationScope, claim: OperationClaim): Promise<boolean> {
      return (
        (await db.execute(
          `UPDATE operations SET claim_token = NULL, claim_until = NULL,
           next_check_at = now() + make_interval(secs => CASE
             WHEN cancel_requested_at IS DISTINCT FROM ?::text THEN 0
             WHEN ${RECENT_OPERATION_EXECUTION_SQL} THEN 2
             WHEN status <> ? THEN 15 ELSE
             LEAST(CASE WHEN next_action ->> 'type' = 'sign_in_provider' THEN 60 ELSE 300 END,
               15 * power(2, LEAST(recovery_check_count, 5))) END),
           recovery_check_count = CASE WHEN cancel_requested_at IS DISTINCT FROM ?::text THEN 0
             WHEN status <> ? THEN 0
             WHEN ${RECENT_OPERATION_EXECUTION_SQL} THEN recovery_check_count
             ELSE LEAST(recovery_check_count + 1, 5) END
         WHERE id = ? AND ${scopeSql} AND claim_token = ? AND fence = ? AND claim_until > now()`,
          [
            claim.operation.cancelRequestedAt,
            claim.operation.status,
            claim.operation.cancelRequestedAt,
            claim.operation.status,
            claim.operation.id,
            ...scopeValues(scope),
            claim.token,
            claim.fence,
          ]
        )) === 1
      );
    },

    async release(scope: OperationScope, claim: OperationClaim): Promise<boolean> {
      return db.transaction(async (tx) => {
        const released = await tx.queryOne<{ due: boolean }>(
          `UPDATE operations SET claim_token = NULL, claim_until = NULL WHERE id = ? AND ${scopeSql}
             AND claim_token = ? AND fence = ? RETURNING next_check_at <= now() AS due`,
          [claim.operation.id, ...scopeValues(scope), claim.token, claim.fence]
        );
        if (released === null) return false;
        // Deliver only after the submission claim is released and this transaction commits.
        if (released.due)
          await tx.execute("SELECT pg_notify(?, ?)", [OPERATION_WAKE_CHANNEL, scope.environment]);
        return true;
      });
    },
  };
}

export type OperationsRepository = ReturnType<typeof createOperationsRepository>;

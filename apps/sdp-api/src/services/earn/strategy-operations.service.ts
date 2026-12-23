import { isStructuredProviderRejection } from "@sdp/fee-payment/port";
import { currentClusterScope } from "@sdp/rpc/scope";
import {
  EARN_VAULT_WITHDRAWAL_CANCELLABLE_STATUS,
  type EarnVaultWithdrawalRequestStatus,
} from "@sdp/types/earn";
import { EARN_DEPOSIT_INELIGIBLE } from "@sdp/types/earn-deposit-eligibility";
import {
  type EarnProviderReportStatus,
  providerReportStatusFromData,
  providerSettlementHoldFromData,
} from "@sdp/types/earn-provider-orders";
import type {
  Operation,
  OperationProposalBinding,
  OperationSource,
  OperationStatus,
  OperationWithdrawalRequest,
  SubmitOperation,
} from "@sdp/types/operations";
import { isTerminalOperationStatus, projectedOperationStatus } from "@sdp/types/operations";
import { isStoredDeadlineReached, parseStoredTimestamp } from "@sdp/types/timestamps";
import { getDb } from "@/db/client";
import { createPostgresEarnRepository } from "@/db/repositories/earn.repository.postgres";
import {
  createPostgresEarnMovementsRepository,
  type EarnMovementRow,
  type EarnPositionRow,
} from "@/db/repositories/earn-movements.repository";
import {
  createPostgresEarnVaultWithdrawalRequestsRepository,
  type EarnVaultWithdrawalRequestReadRow,
  type EarnVaultWithdrawalRequestRow,
} from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import type {
  OperationAttempt,
  OperationAuthorization,
  OperationClaim,
  OperationScope,
  OperationUpdate,
} from "@/db/repositories/operations.repository";
import { mapWithConcurrency } from "@/lib/concurrency";
import { AppError, badRequest, conflict, internalError, notFound } from "@/lib/errors";
import { assertMoneyStartAdmitted, MoneyMovementRefusedError } from "@/lib/money-admission";
import { markIdempotencyCommitted } from "@/middleware/idempotency";
import type { AppContext } from "@/routes/earn/context";
import { assertRecordedStrategyDepositAdmitted } from "@/routes/earn/handlers/admission";
import type {
  CustodyTransactionProposer,
  TransactionProposalObservation,
} from "@/services/custody/signing/admitted-transaction-proposer";
import {
  ProposalAdmissionRefusedError,
  ProposalNotSentError,
} from "@/services/custody/signing/admitted-transfer-proposer";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import { earnJurisdictionCredentialOf } from "@/services/earn/jurisdiction-gate";
import { SPONSORSHIP_REFUSAL_MESSAGE } from "@/services/fee-payment-errors";
import { acceptOperationExecution } from "@/services/operation-execution-audit.service";
import { createOperationsService } from "@/services/operations.service";
import { SponsorshipDisabledError } from "@/services/sponsorship-budget.service";
import type { Env } from "@/types/env";
import { isAsyncOwnedAttempt, routeAsyncEarnOperation } from "./async-custody-operations";
import { assertVaultDepositEligible } from "./deposit-eligibility";
import { resolveEarnExecutionClient } from "./execution-registry";
import {
  createOperationObservationRpc,
  type OperationObservationRpc,
  type UnsentTransactionVerdict,
} from "./operation-observation-rpc";
import { createOperationWorkerBudget, type OperationWorkerBudget } from "./operation-worker-budget";
import { epochSecondsIso } from "./provider-lifecycle-time";
import { matchesReviewedRedemption } from "./redemption-release-consent";
import { earnRuntime } from "./runtime";
import { resolveEarnOperationBuild } from "./strategy-operation-build.service";
import {
  advanceCurrentRedemptionRelease,
  projectCurrentRedemptionRelease,
} from "./strategy-redemption-release.service";
import {
  type PreparedStrategySigningTarget,
  signPreparedStrategyTransaction,
  sponsorPreparedStrategyTransaction,
} from "./strategy-transactions.service";
import { projectWithdrawalRecovery } from "./strategy-withdrawal-recovery-projection.service";
import { createVaultDeadline } from "./vault-deadline";
import {
  verifySignedWalletTransaction,
  verifySponsoredOwnerTransaction,
} from "./vault-wallet.service";

export function isTerminalOperation(operation: Operation): boolean {
  return isTerminalOperationStatus(operation.status);
}

const CONFIRMATION = "Waiting for transaction confirmation";
const SETTLEMENT = "Waiting for provider settlement";
/** What an open provider order waits for, by its report status. */
const PROVIDER_WAITS = {
  expected: SETTLEMENT,
  unreported: "Waiting for the provider to report this order",
} as const satisfies Record<EarnProviderReportStatus, string>;

/** What submitted work's evidence reports, and what a caller waits for until it is final. */
interface ObservedProgress {
  status: OperationStatus;
  waitingFor: typeof CONFIRMATION | (typeof PROVIDER_WAITS)[EarnProviderReportStatus] | null;
}

/** What a provider withdrawal request's lifecycle says about its operation. */
function queuedRequestProgress(
  request: EarnVaultWithdrawalRequestStatus,
  current: OperationStatus
): ObservedProgress & { outcome: NonNullable<Operation["result"]>["settlementOutcome"] } {
  switch (request) {
    case "fulfilled":
      return { status: "completed", waitingFor: null, outcome: "delivered" };
    case "cancelled":
      return { status: "cancelled", waitingFor: null, outcome: "cancelled" };
    case "failed":
      return { status: "failed", waitingFor: null, outcome: null };
    // A creation signature is stored before broadcast. Keep creating requests
    // submitted, without regressing an operation already stored as settling.
    case "creating":
      return current === "settling"
        ? { status: "settling", waitingFor: SETTLEMENT, outcome: null }
        : { status: "submitted", waitingFor: CONFIRMATION, outcome: null };
    case "pending":
    case "fulfillable":
    case "expired_cancelable":
    case "cancelling":
    case "closed_or_unknown":
      return { status: "settling", waitingFor: SETTLEMENT, outcome: null };
    default: {
      const unknownStatus: never = request;
      throw internalError(`Unknown withdrawal request status: ${unknownStatus}`);
    }
  }
}

/** What an operation's vault movement says about it; operations never record custodial ones. */
function movementProgress(movement: EarnMovementRow): ObservedProgress {
  switch (movement.status) {
    case "failed":
      return { status: "failed", waitingFor: null };
    case "finalized":
      return { status: "completed", waitingFor: null };
    case "requested":
    case "submitted":
    case "confirmed":
      if (movement.chain_finalized_at === null)
        return { status: "submitted", waitingFor: CONFIRMATION };
      return {
        status: "settling",
        waitingFor: PROVIDER_WAITS[providerReportStatusFromData(movement.provider_data)],
      };
    case "processing":
    case "pending_approval":
    case "completed":
    case "partially_completed":
    case "cancelled":
      throw internalError("Operation movement is not a vault transaction");
    default: {
      const unknownStatus: never = movement.status;
      throw internalError(`Unknown movement status: ${unknownStatus}`);
    }
  }
}

function waitFor(progress: ObservedProgress): Operation["nextAction"] {
  return progress.waitingFor === null ? null : { type: "wait", reason: progress.waitingFor };
}

function positionSource(position: EarnPositionRow): OperationSource {
  if (position.custody_wallet_id !== null) return { walletId: position.custody_wallet_id };
  if (position.owner_address !== null) return { ownerAddress: position.owner_address };
  throw internalError("Operation position has no source");
}

/**
 * The error a projection reports. Evidence replaces a recovery error left by an earlier worker
 * pass: a failure or settlement hold carries one, and a terminal operation keeps its own.
 */
function projectedError(
  operation: Operation,
  failure: NonNullable<Operation["error"]> | null
): Operation["error"] {
  return isTerminalOperation(operation) ? operation.error : failure;
}

function projectWithdrawalRequest(
  request: EarnVaultWithdrawalRequestRow,
  unresolved: boolean
): OperationWithdrawalRequest | undefined {
  if (request.mechanism === "operator_redemption") {
    return unresolved
      ? { status: "closed_or_unknown", paymentCanStartAt: null, sharesRecoverableAfter: null }
      : undefined;
  }
  // Until creation is observed, the row can still hold the build's provisional dates.
  const observed = request.creation_timestamp !== null;
  return {
    status: request.status,
    paymentCanStartAt:
      observed && request.maturity_timestamp !== null
        ? epochSecondsIso(request.maturity_timestamp)
        : null,
    sharesRecoverableAfter:
      observed && request.deadline_timestamp !== null
        ? epochSecondsIso(request.deadline_timestamp)
        : null,
  };
}

/** Only a proven match establishes cancellation. Without a release, use the request itself. */
function releasedRequestStatus(
  status: EarnVaultWithdrawalRequestStatus,
  cancelsRequest: boolean | null | undefined
): EarnVaultWithdrawalRequestStatus {
  switch (cancelsRequest) {
    case undefined:
      return status;
    case true:
      return "cancelled";
    case false:
    case null:
      return "closed_or_unknown";
    default: {
      const exhaustive: never = cancelsRequest;
      throw internalError(`Unknown release outcome: ${String(exhaustive)}`);
    }
  }
}

// Older workers could mark the request a release closed as superseded.
// Only that specific failure is safe to correct before the repair runs.
function repairsSupersededFailure(
  operation: Operation,
  cancelsRequest: boolean | null | undefined
): boolean {
  return (
    cancelsRequest === true &&
    operation.status === "failed" &&
    operation.error?.code === "REDEMPTION_SUPERSEDED"
  );
}

async function projectQueuedOperation(
  env: Env,
  scope: OperationScope,
  operation: Operation,
  requestId: string,
  snapshot?: { request: EarnVaultWithdrawalRequestReadRow; position: EarnPositionRow | null }
): Promise<Operation> {
  const requests = createPostgresEarnVaultWithdrawalRequestsRepository(getDb(env));
  const request =
    snapshot?.request ??
    (await requests.getById({
      organizationId: scope.organizationId,
      environment: scope.environment,
      withdrawalRequestId: requestId,
    }));
  if (request === null || request.project_id !== scope.projectId)
    throw notFound("Operation withdrawal request");
  const position =
    snapshot === undefined
      ? await createPostgresEarnMovementsRepository(getDb(env)).getPositionById({
          organizationId: scope.organizationId,
          environment: scope.environment,
          positionId: request.position_id,
        })
      : snapshot.position;
  const strategyId = position?.strategy_id;
  // A finalized release ends every open request at its reused address, but cancelled only the one
  // it names. SDP never learned how an older one ended.
  const release =
    request.mechanism === "operator_redemption"
      ? await requests.findSupersedingRedemptionRelease({
          ...scope,
          withdrawalRequestId: requestId,
        })
      : null;
  const superseded = release?.cancelsRequest === false;
  const requestStatus = releasedRequestStatus(request.status, release?.cancelsRequest);
  const progress = superseded
    ? { status: "failed" as const, waitingFor: null, outcome: null }
    : queuedRequestProgress(requestStatus, operation.status);
  const { status } = progress;
  const failure = superseded
    ? {
        code: "REDEMPTION_SUPERSEDED",
        message:
          "Tracking ended without proof of a payout: a later redemption from this wallet was cancelled",
      }
    : {
        code: request.failure_code ?? "TRANSACTION_FAILED",
        message: request.failure_reason ?? "Withdrawal request failed",
      };
  const repaired = repairsSupersededFailure(operation, release?.cancelsRequest);
  const projected = repaired ? "cancelled" : projectedOperationStatus(operation.status, status);
  const observedAt = release?.finalizedAt ?? request.updated_at;
  const cancelRequestedAt = release?.cancelsRequest
    ? release.acceptedAt
    : request.cancel_requested_at;
  return {
    ...operation,
    // Request evidence can advance before the operation worker records progress.
    updatedAt:
      parseStoredTimestamp(observedAt) > parseStoredTimestamp(operation.updatedAt)
        ? observedAt
        : operation.updatedAt,
    status: projected,
    nextAction: isTerminalOperationStatus(projected) ? null : waitFor(progress),
    // The provider holds this request now, so only its own cancellation counts from here.
    canCancel:
      release === null &&
      cancelRequestedAt === null &&
      !isTerminalOperation(operation) &&
      request.status === EARN_VAULT_WITHDRAWAL_CANCELLABLE_STATUS[request.mechanism],
    cancelRequestedAt,
    error: repaired ? null : projectedError(operation, status === "failed" ? failure : null),
    result: {
      positionId: request.position_id,
      strategyId: strategyId ?? undefined,
      source:
        request.custody_wallet_id === null
          ? { ownerAddress: request.owner_address }
          : { walletId: request.custody_wallet_id },
      signature:
        request.closing_signature ??
        request.cancel_signature ??
        (release?.cancelsRequest ? release.signature : null) ??
        request.creation_signature,
      settledAmount:
        release !== null || request.assets_paid === null
          ? null
          : { mint: request.token_mint, value: request.assets_paid },
      settlementOutcome: projected === status ? progress.outcome : null,
      ...(request.mechanism === "solver_queue" &&
        request.creation_timestamp !== null && {
          requestAmount: { mint: request.token_mint, value: request.quoted_assets },
        }),
      withdrawalRequest: projectWithdrawalRequest(
        request,
        projected === "settling" && requestStatus === "closed_or_unknown"
      ),
      movementId: request.payout_movement_id ?? undefined,
    },
  };
}

/** A pure database projection. Polling never signs, proposes or broadcasts. */
export async function projectEarnOperation(
  env: Env,
  scope: OperationScope,
  operation: Operation
): Promise<Operation> {
  switch (operation.resourceRef?.kind) {
    case "earn.redemption_release":
      return projectCurrentRedemptionRelease(env, scope, operation, operation.resourceRef.id);
    case "earn.withdrawal_recovery":
      return projectWithdrawalRecovery(env, scope, operation, operation.resourceRef.id);
    case "earn.withdrawal_request":
      return projectQueuedOperation(env, scope, operation, operation.resourceRef.id);
    case "earn.movement":
      break;
    default:
      return operation;
  }
  const ledger = createPostgresEarnMovementsRepository(getDb(env));
  const movement = await ledger.getMovementById({
    organizationId: scope.organizationId,
    movementId: operation.resourceRef.id,
  });
  if (
    movement === null ||
    movement.environment !== scope.environment ||
    movement.project_id !== scope.projectId
  ) {
    throw notFound("Operation movement");
  }
  const position = await ledger.getPositionById({
    organizationId: scope.organizationId,
    environment: scope.environment,
    positionId: movement.position_id,
  });
  if (position === null) throw internalError("Operation position is missing");
  return projectMovementOperation(operation, movement, position);
}

function projectMovementOperation(
  operation: Operation,
  movement: EarnMovementRow,
  position: EarnPositionRow
): Operation {
  const strategyId =
    position.strategy_id ??
    (operation.intent.kind === "earn.deposit" ? operation.intent.strategyId : undefined);
  const progress = movementProgress(movement);
  const { status } = progress;
  const hold = providerSettlementHoldFromData(movement.provider_data);
  const movementError: Operation["error"] =
    status === "failed"
      ? {
          code: movement.failure_code ?? "TRANSACTION_FAILED",
          message: movement.failure_reason ?? "Strategy transaction failed",
        }
      : null;
  const result: NonNullable<Operation["result"]> = {
    positionId: position.id,
    strategyId: strategyId ?? undefined,
    source: positionSource(position),
    signature: movement.signature,
    settledAmount:
      movement.token_amount_settled !== null && position.token_mint !== null
        ? { mint: position.token_mint, value: movement.token_amount_settled }
        : null,
    settlementOutcome: status === "completed" ? "delivered" : null,
  };
  // A payout swap's delivery, in its own stablecoin, once observed.
  if (movement.payout_swap_mint != null)
    result.settledPayout =
      movement.payout_swap_settled == null
        ? null
        : { mint: movement.payout_swap_mint, value: movement.payout_swap_settled };
  return {
    ...operation,
    updatedAt:
      Date.parse(movement.updated_at) > Date.parse(operation.updatedAt)
        ? movement.updated_at
        : operation.updatedAt,
    status: projectedOperationStatus(operation.status, status),
    nextAction:
      hold === null
        ? waitFor(progress)
        : { type: "wait", reason: "Provider settlement requires investigation" },
    error: projectedError(
      operation,
      hold === null
        ? movementError
        : { code: "PROVIDER_SETTLEMENT_MISMATCH", message: hold.message }
    ),
    result,
  };
}

/** Batch canonical movement/request evidence and positions, preserving input order. */
export async function projectEarnOperations(
  env: Env,
  scope: OperationScope,
  operations: readonly Operation[]
): Promise<Operation[]> {
  const ledger = createPostgresEarnMovementsRepository(getDb(env));
  const movementIds = operations.flatMap((operation) =>
    operation.resourceRef?.kind === "earn.movement" ? [operation.resourceRef.id] : []
  );
  const requestIds = operations.flatMap((operation) =>
    operation.resourceRef?.kind === "earn.withdrawal_request" ? [operation.resourceRef.id] : []
  );
  const [movements, requests] = await Promise.all([
    ledger.getMovementsByIds({ ...scope, movementIds }),
    createPostgresEarnVaultWithdrawalRequestsRepository(getDb(env)).getByIds({
      ...scope,
      withdrawalRequestIds: requestIds,
    }),
  ]);
  const positions = await ledger.getPositionsByIds({
    ...scope,
    positionIds: [...new Set([...movements, ...requests].map((resource) => resource.position_id))],
  });
  const movementById = new Map(movements.map((movement) => [movement.id, movement]));
  const requestById = new Map(requests.map((request) => [request.id, request]));
  const positionById = new Map(positions.map((position) => [position.id, position]));
  return mapWithConcurrency([...operations], 4, async (operation) => {
    if (operation.resourceRef?.kind === "earn.withdrawal_request") {
      const request = requestById.get(operation.resourceRef.id);
      if (request === undefined) throw notFound("Operation withdrawal request");
      return projectQueuedOperation(env, scope, operation, request.id, {
        request,
        position: positionById.get(request.position_id) ?? null,
      });
    }
    if (operation.resourceRef?.kind !== "earn.movement")
      return projectEarnOperation(env, scope, operation);
    const movement = movementById.get(operation.resourceRef.id);
    if (movement === undefined) throw notFound("Operation movement");
    const position = positionById.get(movement.position_id);
    if (position === undefined) throw internalError("Operation position is missing");
    return projectMovementOperation(operation, movement, position);
  });
}

/** Re-admits a deposit for the principal recorded on the attempt being executed. */
async function admitDeposit(env: Env, scope: OperationScope, claim: OperationClaim) {
  const { operation } = claim;
  if (operation.intent.kind !== "earn.deposit") return;
  const strategy = await createPostgresEarnRepository(getDb(env)).getStrategyById(
    operation.intent.strategyId
  );
  if (strategy === null || strategy.environment !== scope.environment)
    throw notFound("Earn strategy");
  await assertRecordedStrategyDepositAdmitted(
    env,
    scope,
    strategy,
    earnJurisdictionCredentialOf(claim.attempt.principal)
  );
}

/** Persisted custody signatures still require the recorded actor's live authority. */
async function admitRecordedCustodyBroadcast(
  env: Env,
  scope: OperationScope,
  claim: OperationClaim,
  built: Awaited<ReturnType<typeof resolveEarnOperationBuild>>["target"],
  custodyWalletId: string
): Promise<EffectRefusal | null> {
  const refusal = await admitOperationEffect(
    env,
    scope,
    claim,
    built,
    custodyWalletId,
    "beforeBroadcast"
  );
  if (refusal !== null) return refusal;
  try {
    if (claim.attempt.signedTransaction !== null && claim.attempt.proposalBinding !== null) {
      const custody = new CustodyRuntimeTargets(getDb(env), env);
      const handle = await custody.transactionHandle(
        { organizationId: scope.organizationId, projectId: scope.projectId, custodyWalletId },
        built.movement
      );
      switch (handle.kind) {
        // The attempt was signed by proposal: a wallet that now signs directly is another account.
        case "signer":
          throw new ProposalAdmissionRefusedError(
            "custody_account_changed",
            conflict("Custody transaction account changed")
          );
        case "transaction_proposer":
          await handle.proposer.admit(claim.attempt.proposalBinding);
          break;
        default: {
          const unhandled: never = handle;
          throw new Error(`Unhandled transaction handle: ${JSON.stringify(unhandled)}`);
        }
      }
    }
    return null;
  } catch (error) {
    if (
      !(error instanceof ProposalAdmissionRefusedError) &&
      !(error instanceof MoneyMovementRefusedError) &&
      !(error instanceof AppError && (error.code === "BAD_REQUEST" || error.code === "FORBIDDEN"))
    )
      throw error;
    await createOperationsService(env).repository.restrictToObservation(scope, claim);
    return PERMISSION_WITHDRAWN;
  }
}

/** Why a new effect was refused, as the failed operation reports it. */
interface EffectRefusal {
  code: "SIGNING_REJECTED" | "DEPOSIT_REFUSED";
  message: string;
}

const PERMISSION_WITHDRAWN: EffectRefusal = {
  code: "SIGNING_REJECTED",
  message: "Permission was withdrawn before signing",
};

/**
 * The deposit refusal an earlier worker pass recorded on this operation, if it
 * is still the recorded error. Custody recovery runs across passes — the pass
 * that refuses ends with the signing request still being cancelled at the
 * provider — and every later pass must keep reporting it until the operation
 * ends, instead of substituting a generic signing outcome.
 */
function recordedDepositRefusal(operation: Operation): Operation["error"] {
  return operation.error?.code === "DEPOSIT_REFUSED" ? operation.error : null;
}

/**
 * Exits bypass commercial admission, but never the submitted operation's current permission.
 * Returns null when admitted, else the refusal, having restricted the attempt to observation.
 */
async function admitOperationEffect(
  env: Env,
  scope: OperationScope,
  claim: OperationClaim,
  built: PreparedStrategySigningTarget,
  custodyWalletId: string | null,
  check?: "beforeBroadcast" | "permissionOnly"
): Promise<EffectRefusal | null> {
  let stage: "permission" | "deposit" = "permission";
  try {
    await assertMoneyStartAdmitted(
      env,
      scope,
      {
        surface: "job",
        movement: built.movement,
        subjectId: claim.operation.id,
        requiredAction: "earn.execute",
      },
      { custodyWalletId }
    );
    if (
      built.release &&
      !(await matchesReviewedRedemption(env, scope.environment, built, built.release))
    ) {
      const refusal: EffectRefusal = {
        code: "SIGNING_REJECTED",
        message:
          "The pending withdrawal changed after this cancellation was reviewed. If it's still pending, cancel it again.",
      };
      await createOperationsService(env).repository.restrictToObservation(scope, claim, refusal);
      return refusal;
    }
    if (check === "permissionOnly") return null;
    stage = "deposit";
    await admitDeposit(env, scope, claim);
    if (check === "beforeBroadcast" && built.movement === "earn.deposit") {
      // Check the stored recipient before an SDP broadcast or the initial request
      // for provider execution. Pending approvals only need the permission check.
      const client = resolveEarnExecutionClient(env, built.provider, createVaultDeadline());
      if (client === null) throw badRequest("This deposit provider is no longer available");
      await assertVaultDepositEligible(client, earnRuntime(env), {
        providerReference: built.vault_address,
        owner: built.owner_address,
      });
    }
    return null;
  } catch (error) {
    const refused =
      error instanceof MoneyMovementRefusedError ||
      (error instanceof AppError &&
        (error.code === "BAD_REQUEST" ||
          error.code === "FORBIDDEN" ||
          (stage === "deposit" &&
            error.code === "CONFLICT" &&
            error.details?.reason === EARN_DEPOSIT_INELIGIBLE)));
    if (!refused) {
      throw error;
    }
    // A strategy that stopped admitting the deposit refused it; the caller kept permission.
    const refusal: EffectRefusal =
      stage === "deposit"
        ? {
            code: "DEPOSIT_REFUSED",
            message: error.message || "The strategy no longer accepts this deposit",
          }
        : PERMISSION_WITHDRAWN;
    await createOperationsService(env).repository.restrictToObservation(scope, claim, refusal);
    return refusal;
  }
}

/**
 * What signed bytes SDP will not send become once retained history has a verdict: still
 * reconciling, ended, or undefined once they landed, so they are observed like any sent
 * transaction. They end failed even after a cancellation request: a terminal cancellation needs
 * an authoritative resource reference, and bytes SDP never sent have none.
 */
function unsentSignatureUpdate(
  verdict: UnsentTransactionVerdict,
  operationError: Operation["error"]
): OperationUpdate | undefined {
  const depositRefused = operationError?.code === "DEPOSIT_REFUSED";
  switch (verdict) {
    case "landed":
      return undefined;
    case "pending":
      return {
        status: "awaiting_signature",
        nextAction: {
          type: "wait",
          reason: "Reconciling the signed transaction without sending it",
        },
        resourceRef: null,
        error: depositRefused ? operationError : null,
      };
    case "expired":
      return {
        status: "failed",
        nextAction: null,
        resourceRef: null,
        error: depositRefused
          ? operationError
          : {
              code: "TRANSACTION_EXPIRED",
              message: "The signed transaction expired before it was sent",
            },
      };
    default: {
      const unknownVerdict: never = verdict;
      throw internalError(`Unknown unsent transaction verdict: ${unknownVerdict}`);
    }
  }
}

/**
 * Observe signed bytes SDP will not send. A release is adopted for observation either way: it
 * proves its own absence before failing. Other unsent bytes end only once retained history
 * proves they can never land. Undefined once the bytes are seen, so they are adopted like any
 * sent transaction.
 */
async function observeUnsentSignature(input: {
  scope: OperationScope;
  built: PreparedStrategySigningTarget;
  signedTransaction: string;
  currentRelease: boolean;
  operationError: Operation["error"];
  refusal: EffectRefusal | null;
  observations: OperationObservationRpc;
  workerBudget: OperationWorkerBudget;
}): Promise<OperationUpdate | undefined> {
  const signed = await verifySignedWalletTransaction(input.built, input.signedTransaction);
  input.workerBudget.assertCanStart();
  if (input.currentRelease) return undefined;
  if (await input.observations.hasSignature(input.scope, signed.signature)) return undefined;
  const verdict = await input.observations.unsentVerdict(
    input.scope,
    signed.signature,
    BigInt(input.built.last_valid_block_height)
  );
  return unsentSignatureUpdate(verdict, input.refusal ?? input.operationError);
}

/** A ledger admission refusal does not prove that exposed signed bytes never landed. */
function depositExposureRefusal(
  cause: unknown,
  built: PreparedStrategySigningTarget,
  broadcast: boolean
): EffectRefusal | null {
  if (
    !broadcast ||
    built.movement !== "earn.deposit" ||
    !(cause instanceof AppError) ||
    cause.code !== "VAULT_EXPOSURE_CAP"
  )
    return null;
  return { code: "DEPOSIT_REFUSED", message: cause.message };
}

function isUnavailableWithdrawalRecovery(
  cause: unknown,
  built: PreparedStrategySigningTarget
): boolean {
  return (
    built.movement === "earn.queued_withdraw_cancel" &&
    cause instanceof AppError &&
    cause.details?.reason === "withdrawal_recovery_unavailable"
  );
}

/**
 * Only a definitive custody or sponsor refusal ends signing. Unknown outcomes
 * propagate to recovery, which retains the original attempt and its accounting.
 */
async function operationSigningResult(
  sign: () => Promise<string>
): Promise<string | OperationUpdate> {
  try {
    return await sign();
  } catch (error) {
    let refusal: Operation["error"];
    if (error instanceof SponsorshipDisabledError) {
      refusal = {
        code: "SIGNING_REJECTED",
        message: "SDP sponsorship is disabled for this project.",
      };
    } else if (isStructuredProviderRejection(error)) {
      refusal = { code: "SIGNING_REJECTED", message: SPONSORSHIP_REFUSAL_MESSAGE };
    } else if (
      error instanceof AppError &&
      (error.code === "CUSTODY_POLICY_REFUSED" || error.code === "SIGNING_REJECTED")
    ) {
      refusal = { code: error.code, message: error.message };
    } else {
      throw error;
    }
    return { status: "failed", nextAction: null, resourceRef: null, error: refusal };
  }
}

export async function advanceEarnOperation(
  env: Env,
  scope: OperationScope,
  claim: OperationClaim,
  observations: OperationObservationRpc = createOperationObservationRpc()
): Promise<Operation> {
  if (scope.environment !== currentClusterScope().environment)
    throw internalError("Operation cluster scope changed");
  if (isTerminalOperation(claim.operation)) return claim.operation;
  return advanceActiveEarnOperation(env, scope, claim, observations);
}

async function advanceActiveEarnOperation(
  env: Env,
  scope: OperationScope,
  claim: OperationClaim,
  observations: OperationObservationRpc
): Promise<Operation> {
  const workerBudget = createOperationWorkerBudget();
  if (claim.operation.resourceRef?.kind === "earn.redemption_release")
    return advanceCurrentRedemptionRelease(env, scope, claim, observations);
  const service = createOperationsService(env);
  const update = (change: OperationUpdate) => service.transition(scope, claim, change);
  if (
    claim.operation.resourceRef?.kind === "earn.movement" ||
    claim.operation.resourceRef?.kind === "earn.withdrawal_request" ||
    claim.operation.resourceRef?.kind === "earn.withdrawal_recovery"
  ) {
    const projected = await projectEarnOperation(env, scope, claim.operation);
    return update({
      status: projected.status,
      nextAction: projected.nextAction,
      resourceRef: projected.resourceRef,
      error: projected.error,
    });
  }
  const {
    target: built,
    transactionScope,
    submit,
    currentRelease,
  } = await resolveEarnOperationBuild(env, scope, claim);
  let attempt = claim.attempt;
  let signedTransaction = attempt.signedTransaction;
  const stopping = claim.operation.cancelRequestedAt !== null;
  let observeOnly = stopping || (attempt.observationOnly && attempt.executionLane !== "async");
  let refusal: EffectRefusal | null = null;
  async function admitNewEffect(check?: "beforeBroadcast" | "permissionOnly"): Promise<boolean> {
    if (observeOnly) return false;
    refusal = await admitOperationEffect(
      env,
      scope,
      claim,
      built,
      transactionScope.custodyWalletId,
      check
    );
    observeOnly = refusal !== null;
    return refusal === null;
  }
  const refuseUnsentSignature = () =>
    update({
      status: "failed",
      nextAction: null,
      resourceRef: null,
      error: refusal ?? recordedDepositRefusal(claim.operation) ?? PERMISSION_WITHDRAWN,
    });
  const asyncRoute = await routeAsyncEarnOperation({
    env,
    scope,
    claim,
    built,
    currentRelease,
    custodyWalletId: transactionScope.custodyWalletId,
    signedTransaction,
    observeOnly,
    admit: async (phase) => {
      if (await admitNewEffect(phase === "create" ? "beforeBroadcast" : "permissionOnly"))
        return { allowed: true };
      return { allowed: false, error: refusal ?? PERMISSION_WITHDRAWN };
    },
    submitObserved: (transaction, externalId) => submit(transaction, false, externalId),
    update,
  });
  if (asyncRoute.kind === "handled") return asyncRoute.operation;
  observeOnly = asyncRoute.observeOnly;
  if (!observeOnly && signedTransaction === null && transactionScope.custodyWalletId !== null)
    await admitNewEffect();
  if (observeOnly && !stopping && signedTransaction === null && attempt.dispatchStartedAt === null)
    return refuseUnsentSignature();
  async function prepareSponsoredOwnerSignature(): Promise<Operation | undefined> {
    const signing = attempt.embeddedSigning;
    if (
      signing?.stage !== "owner_signed" ||
      built.fee_mode !== "sponsored" ||
      !claim.operation.intent.sponsorFees
    )
      throw internalError("Accepted wallet submission has no stored signed transaction");
    // An owner-only signature cannot land. Never start sponsorship during observation.
    if (stopping)
      return update({
        status: "cancelled",
        nextAction: null,
        resourceRef: { kind: "operation.preparation", id: built.id },
        error: null,
      });
    if (!(await admitNewEffect())) return refuseUnsentSignature();
    workerBudget.assertCanStart();
    if (
      isStoredDeadlineReached(claim.operation.terms.expiresAt, Date.now()) ||
      (await observations.confirmedHeight(scope)) > BigInt(built.last_valid_block_height)
    )
      return update({
        status: "failed",
        nextAction: null,
        resourceRef: null,
        error: {
          code: "TRANSACTION_EXPIRED",
          message: "The transaction expired before sponsorship. Prepare a new transaction.",
        },
      });
    const result = await operationSigningResult(() =>
      sponsorPreparedStrategyTransaction(
        env,
        transactionScope,
        built,
        signing.ownerSignedTransaction,
        workerBudget
      )
    );
    if (typeof result !== "string") return update(result);
    signedTransaction = result;
  }
  // These helpers capture the same leased action; extraction does not add a
  // signing authority, retry identity, or independent lifecycle state.
  async function pendingCustodyProposal(
    proposer: CustodyTransactionProposer,
    binding: NonNullable<OperationAttempt["proposalBinding"]>,
    observation: TransactionProposalObservation,
    expired: boolean
  ): Promise<Operation> {
    if (await admitNewEffect()) {
      try {
        await proposer.admit(binding);
      } catch (error) {
        if (!(error instanceof ProposalAdmissionRefusedError)) throw error;
        await service.repository.restrictToObservation(scope, claim);
        observeOnly = true;
      }
    }
    if (expired || observeOnly) {
      workerBudget.assertCanStart();
      await proposer.cancel({ binding, unsignedTransaction: built.unsigned_transaction });
    }
    return update({
      status: "awaiting_signature",
      resourceRef: null,
      // A refusal recorded this pass (or an earlier one, while the same
      // cancellation is still in flight) stays the operation's error; the
      // cancellation wait must not clear it.
      error: refusal ?? recordedDepositRefusal(claim.operation),
      nextAction:
        expired || observeOnly
          ? { type: "wait", reason: "Waiting for the original signing request to be cancelled" }
          : {
              type: "sign_in_provider",
              provider: proposer.provider,
              providerTransactionId: observation.providerTransactionId,
              handoffUrl: null,
              instructions: "Sign this transaction with your wallet provider",
            },
    });
  }
  async function readCustodyProposal(
    proposer: CustodyTransactionProposer
  ): Promise<
    | { binding: OperationProposalBinding; observation: TransactionProposalObservation | null }
    | { operation: Operation }
  > {
    let binding = attempt.proposalBinding;
    let observation: TransactionProposalObservation | null;
    if (binding === null) {
      if (isAsyncOwnedAttempt(attempt))
        // The provider-owned execution claimed this attempt: a signing pass must not prepare
        // its own proposal over the same build. Stalling leaves the pass to be retried after
        // the custody ledger decides the execution.
        throw conflict("This operation's execution belongs to its custody provider");
      if (stopping) throw conflict("Operation cancellation was requested");
      await admitDeposit(env, scope, claim);
      if ((await observations.confirmedHeight(scope)) > BigInt(built.last_valid_block_height)) {
        return {
          operation: await update({
            status: "failed",
            nextAction: null,
            resourceRef: null,
            error: {
              code: "TRANSACTION_EXPIRED",
              message: "The transaction expired before signing",
            },
          }),
        };
      }
      workerBudget.assertCanStart();
      binding = await proposer.prepare(attempt.id);
      attempt = await service.recordProposalBinding(scope, claim, binding);
    }
    workerBudget.assertCanStart();
    if (attempt.dispatchStartedAt === null && !(await admitNewEffect()))
      return { operation: await refuseUnsentSignature() };
    const create =
      attempt.dispatchStartedAt === null && !stopping && !observeOnly
        ? await service.markDispatchStarted(scope, claim)
        : false;
    if (create) {
      try {
        observation = await proposer.propose({
          binding,
          unsignedTransaction: built.unsigned_transaction,
        });
      } catch (error) {
        // Only this typed pre-POST refusal proves the provider received nothing.
        if (!(error instanceof ProposalNotSentError)) throw error;
        return {
          operation: await update({
            status: "failed",
            resourceRef: { kind: "custody.proposal_not_sent", id: attempt.id },
            error: {
              code: "SIGNING_REJECTED",
              message: "The signing request was not sent",
            },
            nextAction: null,
          }),
        };
      }
    } else {
      // A missing lookup after an uncertain create does not authorize another
      // POST. Keep the original external identity recoverable indefinitely.
      observation = await proposer.read({
        binding,
        unsignedTransaction: built.unsigned_transaction,
      });
    }
    return { binding, observation };
  }
  async function acceptSignedCustodyProposal(
    proposer: CustodyTransactionProposer,
    binding: OperationProposalBinding,
    observation: TransactionProposalObservation,
    expired: boolean
  ): Promise<Operation | undefined> {
    if (observation.signedTransaction === null)
      throw internalError("Signed custody observation has no transaction");
    if (await admitNewEffect()) {
      try {
        await proposer.admit(binding);
      } catch (error) {
        if (!(error instanceof ProposalAdmissionRefusedError)) throw error;
        await service.repository.restrictToObservation(scope, claim);
        observeOnly = true;
      }
    }
    if ((expired || observeOnly) && built.fee_mode === "sponsored") {
      // No sponsor signature was requested for these bytes. Retaining the
      // owner proposal cannot create an executable sponsored transaction.
      return update({
        status: observeOnly ? "cancelled" : "failed",
        resourceRef: { kind: "custody.proposal", id: observation.providerTransactionId },
        // A refusal recorded this pass (or an earlier one, while the same
        // proposal finished signing) stays the operation's error; ending the
        // attempt must not clear it, like the pending and unsent paths.
        error: observeOnly
          ? (refusal ?? recordedDepositRefusal(claim.operation))
          : {
              code: "TRANSACTION_EXPIRED",
              message: "The signing request expired",
            },
        nextAction: null,
      });
    }
    observeOnly ||= expired;
    // A provider signature does not restore withdrawn spend authority.
    if (observeOnly) signedTransaction = observation.signedTransaction;
    else {
      await admitDeposit(env, scope, claim);
      const ownerSignedTransaction = observation.signedTransaction;
      const sponsorship = await operationSigningResult(() =>
        sponsorPreparedStrategyTransaction(
          env,
          transactionScope,
          built,
          ownerSignedTransaction,
          workerBudget
        )
      );
      if (typeof sponsorship !== "string") return update(sponsorship);
      signedTransaction = sponsorship;
    }
  }
  async function prepareCustodyProposal(
    proposer: CustodyTransactionProposer
  ): Promise<Operation | undefined> {
    const result = await readCustodyProposal(proposer);
    if ("operation" in result) return result.operation;
    const { binding, observation } = result;
    if (observation === null)
      return update({
        status: "awaiting_signature",
        resourceRef: null,
        // A refusal recorded this pass is not in the claimed operation's
        // error yet; every branch below reports it, never the stale error.
        error: refusal ?? recordedDepositRefusal(claim.operation),
        nextAction: { type: "wait", reason: "Reconciling the original signing request" },
      });
    const expired =
      (await observations.confirmedHeight(scope)) > BigInt(built.last_valid_block_height);
    switch (observation.phase) {
      case "pending":
        return pendingCustodyProposal(proposer, binding, observation, expired);
      // Past signing at the provider, which refuses to cancel it: wait for it to end.
      case "executing":
        return update({
          status: "awaiting_signature",
          resourceRef: null,
          error: refusal ?? recordedDepositRefusal(claim.operation),
          nextAction: {
            type: "wait",
            reason: "Waiting for the provider to finish the signing request",
          },
        });
      case "failed":
      case "cancelled": {
        const cancelled = stopping && observation.phase === "cancelled";
        return update({
          status: cancelled ? "cancelled" : "failed",
          resourceRef: { kind: "custody.proposal", id: observation.providerTransactionId },
          // A deposit refusal recorded this pass or while the proposal was
          // pending stays the reason the operation ends; the generic signing
          // outcomes only apply when no refusal was recorded.
          error: cancelled
            ? null
            : (refusal ??
              recordedDepositRefusal(claim.operation) ?? {
                code: expired ? "TRANSACTION_EXPIRED" : "SIGNING_REJECTED",
                message: expired ? "The signing request expired" : "The signing request ended",
              }),
          nextAction: null,
        });
      }
      case "signed":
        return acceptSignedCustodyProposal(proposer, binding, observation, expired);
      default: {
        const unhandled: never = observation.phase;
        throw new Error(`Unhandled custody proposal phase: ${String(unhandled)}`);
      }
    }
  }
  async function prepareCustodySignature(): Promise<Operation | undefined> {
    const movement = built.movement;
    const custodyWalletId = transactionScope.custodyWalletId;
    if (custodyWalletId === null) throw internalError("Custody signing has no wallet");
    const custody = new CustodyRuntimeTargets(getDb(env), env);
    const handle = await custody.transactionHandle(
      { organizationId: scope.organizationId, projectId: scope.projectId, custodyWalletId },
      movement
    );
    switch (handle.kind) {
      case "signer": {
        if (isAsyncOwnedAttempt(attempt))
          // The provider-owned execution claimed this attempt: signing over the same build
          // here could double-spend it. Stalling leaves the pass to be retried after the
          // custody ledger decides the execution.
          throw conflict("This operation's execution belongs to its custody provider");
        if (stopping) throw conflict("Operation cancellation was requested");
        await admitDeposit(env, scope, claim);
        if ((await observations.confirmedHeight(scope)) > BigInt(built.last_valid_block_height)) {
          return update({
            status: "failed",
            nextAction: null,
            resourceRef: null,
            error: {
              code: "TRANSACTION_EXPIRED",
              message: "The transaction expired before signing",
            },
          });
        }
        if (!(await admitNewEffect())) return refuseUnsentSignature();
        const signing = await operationSigningResult(() =>
          signPreparedStrategyTransaction(env, transactionScope, built, workerBudget)
        );
        if (typeof signing !== "string") return update(signing);
        signedTransaction = signing;
        break;
      }
      case "transaction_proposer": {
        const outcome = await prepareCustodyProposal(handle.proposer);
        if (outcome !== undefined) return outcome;
        break;
      }
      default: {
        const unhandled: never = handle;
        throw new Error(`Unhandled transaction handle: ${JSON.stringify(unhandled)}`);
      }
    }
  }
  async function completeSignature(): Promise<Operation | undefined> {
    const outcome =
      transactionScope.custodyWalletId === null
        ? await prepareSponsoredOwnerSignature()
        : await prepareCustodySignature();
    if (outcome !== undefined) return outcome;
    if (signedTransaction === null) throw internalError("Signing returned no transaction");
    const signed = await verifySignedWalletTransaction(built, signedTransaction);
    attempt = await service.recordSignedAttempt(scope, claim, {
      signedTransaction: signed.signedTransactionBase64,
      signature: signed.signature,
      lastValidBlockHeight: built.last_valid_block_height,
    });
    signedTransaction = attempt.signedTransaction;
  }
  if (signedTransaction === null) {
    const outcome = await completeSignature();
    if (outcome !== undefined) return outcome;
  }
  if (signedTransaction === null) throw internalError("Operation has no signed transaction");
  if (!observeOnly && transactionScope.custodyWalletId !== null) {
    refusal = await admitRecordedCustodyBroadcast(
      env,
      scope,
      claim,
      built,
      transactionScope.custodyWalletId
    );
    observeOnly = refusal !== null;
  }
  if (!observeOnly && transactionScope.custodyWalletId === null)
    await admitNewEffect("beforeBroadcast");
  // A late owner signature after cancellation is retained for observation,
  // never used as permission to initiate a fresh broadcast.
  const broadcast = !observeOnly;
  if (!broadcast) {
    await service.repository.restrictToObservation(scope, claim);
    const unsent = await observeUnsentSignature({
      scope,
      built,
      signedTransaction,
      currentRelease,
      operationError: claim.operation.error,
      refusal,
      observations,
      workerBudget,
    });
    if (unsent !== undefined) return update(unsent);
  }
  workerBudget.assertCanStart();
  if (broadcast) await service.markDispatchStarted(scope, claim);
  let resourceRef: Operation["resourceRef"];
  try {
    resourceRef = await submit(signedTransaction, broadcast);
  } catch (error) {
    const exposureRefusal = depositExposureRefusal(error, built, broadcast);
    if (exposureRefusal !== null) {
      // The ledger refused before broadcast, but exposed bytes can still land independently.
      await service.repository.restrictToObservation(scope, claim, exposureRefusal);
      return update({
        status: "awaiting_signature",
        nextAction: {
          type: "wait",
          reason: "Reconciling the refused deposit without sending it",
        },
        resourceRef: null,
        error: exposureRefusal,
      });
    }
    if (!isUnavailableWithdrawalRecovery(error, built)) throw error;
    return update({
      status: "failed",
      nextAction: null,
      resourceRef: null,
      error: {
        code: "TRANSACTION_FAILED",
        message: "The withdrawal was paid or closed before this cancellation was recorded",
      },
    });
  }
  return update({
    status: "submitted",
    nextAction: { type: "wait", reason: "Waiting for transaction confirmation" },
    resourceRef,
    error: null,
  });
}

/** Acknowledgement only. Every signer, provider proposal and send runs in the worker. */
export async function submitEarnOperation(
  env: Env,
  scope: OperationScope,
  id: string,
  input: SubmitOperation,
  c: AppContext
) {
  const service = createOperationsService(env);
  const claim = await service.claimSubmission(scope, id, input);
  try {
    const { target, transactionScope } = await resolveEarnOperationBuild(env, scope, claim);
    let verifiedSigned: OperationAuthorization | undefined;
    if (transactionScope.custodyWalletId !== null && input.signedTransaction !== undefined) {
      throw badRequest("Custody transactions are signed through their configured provider");
    }
    if (transactionScope.custodyWalletId === null && input.signedTransaction !== undefined) {
      if (target.fee_mode === "sponsored") {
        if (!claim.operation.intent.sponsorFees || claim.operation.intent.feePayer !== undefined)
          throw conflict("The operation did not request SDP sponsorship");
        verifiedSigned = {
          stage: "owner_signed",
          ownerSignedTransaction: await verifySponsoredOwnerTransaction(
            target,
            input.signedTransaction
          ),
        };
      } else {
        const signed = await verifySignedWalletTransaction(target, input.signedTransaction);
        verifiedSigned = {
          stage: "fully_signed",
          signedTransaction: signed.signedTransactionBase64,
          signature: signed.signature,
          lastValidBlockHeight: target.last_valid_block_height,
        };
      }
    } else if (
      transactionScope.custodyWalletId === null &&
      claim.attempt.signedTransaction === null &&
      claim.attempt.embeddedSigning?.stage !== "owner_signed"
    ) {
      throw badRequest("Sign the advertised transaction before submitting");
    }
    if (claim.operation.cancelRequestedAt !== null)
      await service.repository.restrictToObservation(scope, claim);
    await acceptOperationExecution(c, scope, claim, verifiedSigned);
    markIdempotencyCommitted(c);
    if (claim.recoveryRequired) return await projectEarnOperation(env, scope, claim.operation);
    return await service.transition(scope, claim, {
      status: "queued",
      nextAction: { type: "wait", reason: "Execution queued" },
      resourceRef: null,
      error: null,
    });
  } finally {
    await service.repository.release(scope, claim);
  }
}

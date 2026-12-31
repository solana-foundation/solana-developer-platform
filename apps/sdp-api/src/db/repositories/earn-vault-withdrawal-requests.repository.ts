import type { SdpEnvironment } from "@sdp/types/api-keys";
import { CUSTODY_ASYNC_ENDED_STATUSES } from "@sdp/types/custody-async-transactions";
import {
  EARN_CLOSED_VAULT_WITHDRAWAL_REQUEST_STATUSES,
  EARN_IN_FLIGHT_VAULT_WITHDRAWAL_ACTION_STATUSES,
  EARN_LANDED_VAULT_WITHDRAWAL_ACTION_STATUSES,
  EARN_LIVE_VAULT_WITHDRAWAL_REQUEST_STATUSES,
  EARN_OPEN_VAULT_WITHDRAWAL_REQUEST_STATUSES,
  EARN_SOLVER_CANCEL_ATTEMPT_REQUEST_STATUSES,
  EARN_TERMINAL_VAULT_WITHDRAWAL_REQUEST_STATUSES,
  EARN_VAULT_WITHDRAWAL_ACTION_TRANSITIONS,
  EARN_VAULT_WITHDRAWAL_CANCELLABLE_STATUS,
  EARN_VAULT_WITHDRAWAL_REQUEST_TRANSITIONS,
  type EarnVaultWithdrawalActionStatus,
  type EarnVaultWithdrawalMechanism,
  type EarnVaultWithdrawalRequestStatus,
  isClosedVaultWithdrawalRequestStatus,
} from "@sdp/types/earn";
import {
  type EarnTransactionFailureCode,
  type OperationReference,
  TERMINAL_OPERATION_STATUSES,
} from "@sdp/types/operations";
import { timestampInputSchema } from "@sdp/types/timestamps";
import {
  type DatabaseClient as AppDb,
  asTransactionalClient,
  type DatabaseExecutor,
} from "@/db/client";
import { sqlLiteralList } from "@/db/postgres-utils";
import {
  type ClaimDiscoveredStrategyPositionInput,
  claimDiscoveredStrategyPosition,
  fulfilledQueueQuantity,
  fulfilledQueueReference,
  queuedFulfillmentMovementId,
} from "@/db/repositories/earn-movements.repository";
import {
  acceptCurrentRedemptionReleaseWithin,
  CURRENT_REDEMPTION_RELEASE_COVERS_REQUEST_SQL,
  type CurrentRedemptionReleaseRepository,
  createCurrentRedemptionReleaseRepository,
  FINALIZED_CURRENT_REDEMPTION_RELEASE_COVERS_REQUEST_SQL,
  isQueuedBuildFencedByCurrentRedemptionReleaseWithin,
  isRequestFencedByCurrentRedemptionReleaseWithin,
  lockQueuedWithdrawalBuild,
} from "@/db/repositories/earn-redemption-release.repository";
import { AppError, conflict } from "@/lib/errors";
import { withdrawalNotCancellable } from "@/services/earn/vault-refusals";
import {
  claimSelectedEarnObservations,
  readEarnRecoveryObservations,
  scheduleEarnObservations,
} from "./earn-observation-claims";

/** A signed external build can recover this conflict with finalized evidence. */
export class QueuedWithdrawalLeaseConflictError extends AppError {
  constructor() {
    super(
      "CONFLICT",
      "This queued withdrawal build no longer owns its provider nonce. Retry the original signed transaction after finality; do not replace an uncertain signed intent."
    );
  }
}

type EarnVaultWithdrawalRequestActionKind = "request" | "cancel";

/** A request as its scoped reads return it, with what SDP recorded beside it. */
export interface EarnVaultWithdrawalRequestReadRow extends EarnVaultWithdrawalRequestRow {
  /** The ledger movement that recorded its payout: null until SDP stores one. */
  payout_movement_id: string | null;
  /** When a cancellation still in force was accepted for this request, else null. */
  cancel_requested_at: string | null;
}

/** The stored payout movement, by the unique index on `withdrawal_request_id`. */
const PAYOUT_MOVEMENT_ID_SQL = `(SELECT movement.id FROM earn_movements movement
    WHERE movement.withdrawal_request_id = earn_vault_withdrawal_requests.id
      AND movement.organization_id = earn_vault_withdrawal_requests.organization_id
  ) AS payout_movement_id`;

/**
 * Prefer the accepting attempt throughout signing and settlement. Historical
 * actions, custody holds and releases may predate the operation record.
 */
function cancelRequestedAtSql(excludeAttempt = false) {
  return `COALESCE(
    (SELECT sdp_format_timestamp(MIN(sdp_parse_timestamp(attempt.execution_requested_at)))
      FROM operations operation
      JOIN operation_attempts attempt ON attempt.operation_id = operation.id
        AND attempt.action_id = operation.action_id
        AND attempt.action_version = operation.action_version
      JOIN earn_wallet_withdrawal_request_transactions build
        ON build.id = operation.build_ref ->> 'id'
        AND build.organization_id = operation.organization_id
      WHERE earn_vault_withdrawal_requests.status IN (${sqlLiteralList(EARN_SOLVER_CANCEL_ATTEMPT_REQUEST_STATUSES)})
        AND operation.build_ref ->> 'kind' = 'earn.queued_transaction'
        AND attempt.organization_id = operation.organization_id
        AND attempt.project_id = operation.project_id
        AND attempt.environment = operation.environment
        AND operation.organization_id = earn_vault_withdrawal_requests.organization_id
        AND operation.project_id = earn_vault_withdrawal_requests.project_id
        AND operation.environment = earn_vault_withdrawal_requests.environment
        AND (operation.next_check_at IS NOT NULL
          OR build.id = earn_vault_withdrawal_requests.async_cancel_build_id)
        AND operation.status NOT IN (${sqlLiteralList(TERMINAL_OPERATION_STATUSES)})
        AND build.withdrawal_request_id = earn_vault_withdrawal_requests.id
        AND build.action = 'cancel'
        ${excludeAttempt ? "AND attempt.id <> ?" : ""}),
    (SELECT COALESCE(sdp_format_timestamp(sdp_try_parse_timestamp(attempt.execution_requested_at)),
                     action.created_at)
      FROM earn_vault_withdrawal_request_actions action
      LEFT JOIN operation_attempts attempt ON attempt.id = action.client_request_id
        AND attempt.organization_id = action.organization_id
        AND attempt.project_id = action.project_id AND attempt.environment = action.environment
      WHERE action.withdrawal_request_id = earn_vault_withdrawal_requests.id
        AND action.organization_id = earn_vault_withdrawal_requests.organization_id
        AND action.action = 'cancel' AND action.status <> 'failed'),
    (SELECT build.created_at FROM earn_wallet_withdrawal_request_transactions build
      WHERE build.id = earn_vault_withdrawal_requests.async_cancel_build_id
        AND build.organization_id = earn_vault_withdrawal_requests.organization_id),
    (SELECT COALESCE(attempt.execution_requested_at, release.consumed_at)
      FROM earn_vault_withdrawal_request_pda_leases lease
      JOIN earn_wallet_withdrawal_request_transactions release ON release.id = lease.lease_token
      LEFT JOIN operation_attempts attempt ON attempt.id = release.consumed_attempt_id
        AND attempt.organization_id = release.organization_id
        AND attempt.project_id = release.project_id AND attempt.environment = release.environment
      WHERE lease.environment = earn_vault_withdrawal_requests.environment
        AND lease.request_address = earn_vault_withdrawal_requests.request_address
        AND lease.occupied
        AND release.organization_id = earn_vault_withdrawal_requests.organization_id
        AND release.release_creation_signature = earn_vault_withdrawal_requests.creation_signature)
  ) AS cancel_requested_at`;
}

/** Competing reviews have different operation ids. Serialize them on the request itself. */
export async function acceptQueuedWithdrawalWithin(
  tx: DatabaseExecutor,
  scope: { organizationId: string; projectId: string; environment: SdpEnvironment },
  attempt: { id: string; buildRef: OperationReference | null; executionRequestedAt: string | null },
  verifiedOwnerSignature: string | null
): Promise<void> {
  const build = await lockQueuedWithdrawalBuild(tx, scope, attempt);
  if (build?.action !== "cancel") return;
  if (build.mechanism === "operator_redemption") {
    return acceptCurrentRedemptionReleaseWithin(tx, scope, attempt, build);
  }
  if (attempt.executionRequestedAt !== null) return;
  const identity = [
    build.withdrawal_request_id,
    scope.organizationId,
    scope.projectId,
    scope.environment,
  ];
  const where =
    "id = ? AND organization_id = ? AND project_id = ? AND environment = ? AND mechanism = 'solver_queue'";
  const request = await tx.queryOne<
    Pick<EarnVaultWithdrawalRequestRow, "status" | "closing_signature" | "custody_wallet_id">
  >(
    `SELECT status, closing_signature, custody_wallet_id FROM earn_vault_withdrawal_requests WHERE ${where} FOR UPDATE`,
    identity
  );
  // An owner can broadcast the reviewed bytes before /submit. Only the exact
  // verified signature that already closed this escrow may recover its record.
  const recovered =
    request?.status === "cancelled" &&
    request.custody_wallet_id === null &&
    build.custody_wallet_id === null &&
    build.operation_only === true &&
    verifiedOwnerSignature !== null &&
    request.closing_signature === verifiedOwnerSignature;
  if (!recovered && request?.status !== EARN_VAULT_WITHDRAWAL_CANCELLABLE_STATUS.solver_queue)
    throw withdrawalNotCancellable();
  // Read after acquiring the lock so a concurrent acceptance is visible. Our
  // own execution timestamp is already set in this transaction.
  const current = await tx.queryOne<{ cancel_requested_at: string | null }>(
    `SELECT ${cancelRequestedAtSql(true)} FROM earn_vault_withdrawal_requests WHERE ${where}`,
    [attempt.id, ...identity]
  );
  if (current?.cancel_requested_at !== null) throw withdrawalNotCancellable();
}

export interface EarnVaultWithdrawalRequestRow {
  id: string;
  organization_id: string;
  project_id: string | null;
  environment: SdpEnvironment;
  provider: string;
  position_id: string;
  custody_wallet_id: string | null;
  owner_address: string;
  vault_address: string;
  token_mint: string;
  share_mint: string;
  request_address: string;
  status: EarnVaultWithdrawalRequestStatus;
  mechanism: EarnVaultWithdrawalMechanism;
  shares: string;
  quoted_assets: string;
  share_decimals: number;
  asset_decimals: number;
  intermediate_mint: string | null;
  intermediate_amount: string | null;
  discount_bps: number | null;
  nonce: string | null;
  creation_timestamp: string | null;
  /** NULL for legacy rows whose earlier provider observations are unknown. */
  provider_state_observed: boolean | null;
  maturity_timestamp: string | null;
  deadline_timestamp: string | null;
  client_request_id: string;
  idempotency_fingerprint: string;
  creation_signature: string | null;
  cancel_signature: string | null;
  closing_signature: string | null;
  assets_paid: string | null;
  failure_code: EarnTransactionFailureCode | null;
  failure_reason: string | null;
  last_index_error: string | null;
  fulfilled_at: string | null;
  cancelled_at: string | null;
  created_by: string | null;
  initiated_by_key_id: string | null;
  created_at: string;
  updated_at: string;
  last_checked_at: string | null;
  /** Durable due time and short claim lease for provider reconciliation. */
  next_check_at: string | null;
}

export interface EarnVaultWithdrawalRequestActionRow {
  id: string;
  organization_id: string;
  project_id: string | null;
  environment: SdpEnvironment;
  withdrawal_request_id: string;
  action: EarnVaultWithdrawalRequestActionKind;
  status: EarnVaultWithdrawalActionStatus;
  signature: string;
  signed_transaction: string;
  last_valid_block_height: string;
  client_request_id: string;
  idempotency_fingerprint: string;
  failure_code: EarnTransactionFailureCode | null;
  failure_reason: string | null;
  confirmed_at: string | null;
  settled_at: string | null;
  created_by: string | null;
  initiated_by_key_id: string | null;
  created_at: string;
  updated_at: string;
  last_checked_at: string | null;
  unknown_signature_observed_at: string | null;
  absent_creation_observed_at: string | null;
}

export interface EarnWalletWithdrawalRequestTransactionRow {
  id: string;
  organization_id: string;
  project_id: string | null;
  environment: SdpEnvironment;
  provider: string;
  custody_wallet_id?: string | null;
  fee_mode?: "wallet" | "partner" | "sponsored";
  operation_only?: boolean;
  strategy_id?: string | null;
  position_id: string | null;
  withdrawal_request_id: string | null;
  action: EarnVaultWithdrawalRequestActionKind;
  mechanism: EarnVaultWithdrawalMechanism;
  owner_address: string;
  vault_address: string;
  token_mint: string;
  share_mint: string;
  request_address: string;
  shares: string | null;
  quoted_assets: string | null;
  share_decimals: number | null;
  asset_decimals: number | null;
  intermediate_mint: string | null;
  intermediate_amount: string | null;
  discount_bps: number | null;
  maturity_timestamp: string | null;
  deadline_timestamp: string | null;
  fee_payer: string | null;
  unsigned_transaction: string;
  last_valid_block_height: string;
  consumed_action_id: string | null;
  consumed_attempt_id?: string | null;
  release_creation_signature?: string | null;
  release_amount?: string | null;
  release_created_at?: string | null;
  release_finalized_at?: string | null;
  release_absence_observed_at?: string | null;
  consumed_at: string | null;
  created_by: string | null;
  initiated_by_key_id: string | null;
  created_at: string;
  updated_at: string;
}

const EARN_VAULT_WITHDRAWAL_REQUEST_ID_PREFIX = "earn_vault_withdrawal_request_";
const EARN_VAULT_WITHDRAWAL_ACTION_ID_PREFIX = "earn_vault_withdrawal_action_";
const EARN_WALLET_WITHDRAWAL_REQUEST_TRANSACTION_ID_PREFIX =
  "earn_wallet_withdrawal_request_transaction_";

export function generateEarnVaultWithdrawalRequestId(): string {
  return `${EARN_VAULT_WITHDRAWAL_REQUEST_ID_PREFIX}${crypto.randomUUID()}`;
}

export function generateEarnVaultWithdrawalRequestActionId(): string {
  return `${EARN_VAULT_WITHDRAWAL_ACTION_ID_PREFIX}${crypto.randomUUID()}`;
}

export function generateEarnWalletWithdrawalRequestTransactionId(): string {
  return `${EARN_WALLET_WITHDRAWAL_REQUEST_TRANSACTION_ID_PREFIX}${crypto.randomUUID()}`;
}

export interface CreateSignedQueuedWithdrawalRequestInput {
  requestId: string;
  actionId: string;
  organizationId: string;
  projectId: string;
  environment: SdpEnvironment;
  provider: string;
  positionId: string;
  /** Authorized retained strategy context, claimed atomically after signature verification. */
  discoveredPosition?: ClaimDiscoveredStrategyPositionInput;
  custodyWalletId?: string | null;
  ownerAddress: string;
  vaultAddress: string;
  tokenMint: string;
  shareMint: string;
  requestAddress: string;
  mechanism: EarnVaultWithdrawalMechanism;
  shares: string;
  quotedAssets: string;
  shareDecimals: number;
  assetDecimals: number;
  intermediateMint?: string | null;
  intermediateAmount?: string | null;
  discountBps?: number | null;
  maturityTimestamp?: string | null;
  deadlineTimestamp?: string | null;
  signature: string;
  signedTransaction: string;
  lastValidBlockHeight: string;
  clientRequestId: string;
  idempotencyFingerprint: string;
  /** Exact transient shared-PDA lease that this signed request is promoting. */
  pdaLeaseToken: string;
  walletTransactionId?: string;
  /** Only after the exact externally signed transaction succeeded at finality. */
  recoverFinalizedWalletBuild?: boolean;
  /** Chain execution already verified before this write. Provider payout remains separate. */
  chainFinalized?: boolean;
  createdBy?: string | null;
  initiatedByKeyId?: string | null;
}

interface CreateSignedQueuedWithdrawalCancelInput {
  actionId: string;
  organizationId: string;
  projectId: string;
  environment: SdpEnvironment;
  withdrawalRequestId: string;
  signature: string;
  signedTransaction: string;
  lastValidBlockHeight: string;
  clientRequestId: string;
  idempotencyFingerprint: string;
  walletTransactionId?: string;
  /** Exact verified wallet bytes already match the authenticated terminal closing transaction. */
  recoverFinalizedWalletBuild?: boolean;
  /** Chain execution already verified before this write. Provider payout remains separate. */
  chainFinalized?: boolean;
  createdBy?: string | null;
  initiatedByKeyId?: string | null;
}

interface CreateWalletQueuedTransactionInput {
  id: string;
  organizationId: string;
  projectId: string;
  environment: SdpEnvironment;
  provider: string;
  custodyWalletId?: string | null;
  feeMode?: "wallet" | "partner" | "sponsored";
  operationOnly?: boolean;
  strategyId?: string | null;
  positionId?: string | null;
  withdrawalRequestId?: string | null;
  action: EarnVaultWithdrawalRequestActionKind;
  ownerAddress: string;
  vaultAddress: string;
  tokenMint: string;
  shareMint: string;
  requestAddress: string;
  mechanism?: EarnVaultWithdrawalMechanism;
  shares?: string | null;
  quotedAssets?: string | null;
  shareDecimals?: number | null;
  assetDecimals?: number | null;
  discountBps?: number | null;
  maturityTimestamp?: string | null;
  deadlineTimestamp?: string | null;
  intermediateMint?: string | null;
  intermediateAmount?: string | null;
  releaseAmount?: string;
  releaseCreationSignature?: string;
  releaseCreatedAt?: string;
  feePayer?: string | null;
  unsignedTransaction: string;
  lastValidBlockHeight: string;
  /** Confirmed height used to reap an abandoned build for this same PDA. */
  currentBlockHeight?: string;
  reservationExpiresAt?: string;
  createdBy?: string | null;
  initiatedByKeyId?: string | null;
  /** Sends the custody review holding this address back to `refresh`, or answers false to keep it. */
  supersede?: (
    tx: DatabaseExecutor,
    scope: { organizationId: string; projectId: string; environment: SdpEnvironment },
    buildId: string
  ) => Promise<boolean>;
}

interface FailQueuedWithdrawalActionInput {
  actionId: string;
  organizationId: string;
  failureCode: EarnTransactionFailureCode;
  failureReason: string;
  nonce?: string | null;
  creationTimestamp?: string | null;
  quotedAssets?: string | null;
  maturityTimestamp?: string | null;
  deadlineTimestamp?: string | null;
  lastIndexError?: string | null;
}

export interface EarnVaultWithdrawalRequestsRepository extends CurrentRedemptionReleaseRepository {
  /** The open redemption its creation signature names, which its reused address alone can't. */
  findOpenRedemptionRequest(input: {
    organizationId: string;
    projectId: string;
    environment: SdpEnvironment;
    positionId: string;
    ownerAddress: string;
    custodyWalletId: string | null;
    creationSignature: string;
  }): Promise<EarnVaultWithdrawalRequestRow | null>;
  acquireRequestReservation(input: {
    id: string;
    organizationId: string;
    projectId: string;
    environment: SdpEnvironment;
    provider: string;
    vaultAddress: string;
    ownerAddress: string;
    requestAddress: string;
    clientRequestId: string;
    idempotencyFingerprint: string;
    expiresAt: string;
    lastValidBlockHeight?: string | null;
    mechanism?: EarnVaultWithdrawalMechanism;
  }): Promise<void>;
  releaseRequestReservation(params: { id: string; organizationId: string }): Promise<void>;
  getById(params: {
    organizationId: string;
    environment: SdpEnvironment;
    withdrawalRequestId: string;
  }): Promise<EarnVaultWithdrawalRequestReadRow | null>;
  /** Canonical request evidence for a scoped operation page. */
  getByIds(params: {
    organizationId: string;
    projectId: string;
    environment: SdpEnvironment;
    withdrawalRequestIds: readonly string[];
  }): Promise<EarnVaultWithdrawalRequestReadRow[]>;
  getByAddress(params: {
    environment: SdpEnvironment;
    provider: string;
    requestAddress: string;
  }): Promise<EarnVaultWithdrawalRequestRow | null>;
  list(params: {
    organizationId: string;
    environment: SdpEnvironment;
    projectId?: string;
    custodyWalletIds?: readonly string[];
    walletOnly?: boolean;
    ownerAddress?: string;
    status?: EarnVaultWithdrawalRequestStatus;
    settled?: boolean;
    before?: { createdAt: string; id: string };
    limit: number;
  }): Promise<{ rows: EarnVaultWithdrawalRequestRow[]; hasMore: boolean }>;
  createSignedRequest(input: CreateSignedQueuedWithdrawalRequestInput): Promise<{
    request: EarnVaultWithdrawalRequestRow;
    action: EarnVaultWithdrawalRequestActionRow;
    replayed: boolean;
  }>;
  createSignedCancel(input: CreateSignedQueuedWithdrawalCancelInput): Promise<{
    request: EarnVaultWithdrawalRequestRow;
    action: EarnVaultWithdrawalRequestActionRow;
    replayed: boolean;
  }>;
  getActionByClientRequestId(params: {
    organizationId: string;
    clientRequestId: string;
  }): Promise<EarnVaultWithdrawalRequestActionRow | null>;
  advanceAction(input: {
    actionId: string;
    organizationId: string;
    toStatus: EarnVaultWithdrawalActionStatus;
    failureReason?: string | null;
  }): Promise<EarnVaultWithdrawalRequestActionRow | null>;
  failActionAndRecoverRequest(input: FailQueuedWithdrawalActionInput): Promise<{
    action: EarnVaultWithdrawalRequestActionRow;
    request: EarnVaultWithdrawalRequestRow;
  } | null>;
  observeExpiredUnknownSignature(input: {
    actionId: string;
    organizationId: string;
    evidence: "cancel_signature" | "absent_creation";
  }): Promise<"first" | "repeat" | "gone">;
  advanceRequest(input: {
    /** Slots of the finalized request and its later payout or cancellation. */
    receiptSlot?: string;
    closingSlot?: string;
    /** Finalized balance before the request consumed shares or a free intermediate. */
    unitsBefore?: string;
    withdrawalRequestId: string;
    organizationId: string;
    toStatus: EarnVaultWithdrawalRequestStatus;
    nonce?: string | null;
    creationTimestamp?: string | null;
    quotedAssets?: string | null;
    maturityTimestamp?: string | null;
    deadlineTimestamp?: string | null;
    closingSignature?: string | null;
    assetsPaid?: string | null;
    failureReason?: string | null;
    lastIndexError?: string | null;
    fulfilledAt?: string | null;
    cancelledAt?: string | null;
    /**
     * Next useful provider read. Terminal transitions always clear it; a
     * nonterminal transition without one preserves the outstanding claim
     * lease instead of recycling the request into an immediate re-claim.
     */
    nextCheckAt?: string | null;
  }): Promise<EarnVaultWithdrawalRequestRow | null>;
  recordIndexError(input: {
    withdrawalRequestId: string;
    error: string;
    /** Earliest time this failed request may be claimed again. */
    retryAt: string;
  }): Promise<void>;
  /** Read fresh unleased candidates for one shared recovery observation. */
  readRecoveryObservations(
    rows: readonly EarnVaultWithdrawalRequestActionRow[]
  ): Promise<{ rows: EarnVaultWithdrawalRequestActionRow[]; skippedLeased: number }>;
  /** Reserve recovery candidates and return their current state after taking ownership. */
  claimRecoveryObservations(
    rows: readonly EarnVaultWithdrawalRequestActionRow[],
    leaseSeconds: number
  ): Promise<{
    rows: EarnVaultWithdrawalRequestActionRow[];
    token: string;
  }>;
  /** Rotate signed-action scan hints without taking processing leases. */
  scheduleDueObservations(
    environment: SdpEnvironment,
    limit: number
  ): Promise<{
    rows: EarnVaultWithdrawalRequestActionRow[];
    scanned: number;
    token: string;
  }>;
  /** One environment's open signed actions, least recently checked first. */
  claimUnsettledActions(params: {
    environment: SdpEnvironment;
    limit: number;
  }): Promise<EarnVaultWithdrawalRequestActionRow[]>;
  /** One environment's open requests that are due for a provider read. */
  claimOpenRequests(params: {
    environment: SdpEnvironment;
    limit: number;
  }): Promise<EarnVaultWithdrawalRequestRow[]>;
  /** Drop one environment's expired, never-broadcast reservations and free PDA leases. */
  cleanupExpiredReservations(params: { environment: SdpEnvironment }): Promise<number>;
  /**
   * Whether `environment` holds any unconsumed external build, so the cleanup
   * reads that cluster's block height only when something could expire.
   */
  hasUnconsumedWalletBuilds(params: { environment: SdpEnvironment }): Promise<boolean>;
  cleanupExpiredWalletBuilds(params: {
    environment: SdpEnvironment;
    currentBlockHeight: string;
  }): Promise<number>;
  createWalletTransaction(
    input: CreateWalletQueuedTransactionInput
  ): Promise<EarnWalletWithdrawalRequestTransactionRow>;
  getWalletTransaction(params: {
    organizationId: string;
    transactionId: string;
  }): Promise<EarnWalletWithdrawalRequestTransactionRow | null>;
}

function mapRequest(row: Record<string, unknown>): EarnVaultWithdrawalRequestRow {
  return {
    ...(row as unknown as EarnVaultWithdrawalRequestRow),
    share_decimals: Number(row.share_decimals),
    asset_decimals: Number(row.asset_decimals),
    mechanism: (row.mechanism ?? "solver_queue") as EarnVaultWithdrawalMechanism,
    custody_wallet_id: (row.custody_wallet_id as string | null | undefined) ?? null,
    discount_bps: row.discount_bps == null ? null : Number(row.discount_bps),
    nonce: row.nonce === null || row.nonce === undefined ? null : String(row.nonce),
    creation_timestamp:
      row.creation_timestamp === null || row.creation_timestamp === undefined
        ? null
        : String(row.creation_timestamp),
    maturity_timestamp: row.maturity_timestamp == null ? null : String(row.maturity_timestamp),
    deadline_timestamp: row.deadline_timestamp == null ? null : String(row.deadline_timestamp),
  };
}

function mapReadRequest(row: Record<string, unknown>): EarnVaultWithdrawalRequestReadRow {
  return {
    ...mapRequest(row),
    payout_movement_id: row.payout_movement_id == null ? null : String(row.payout_movement_id),
    cancel_requested_at: row.cancel_requested_at == null ? null : String(row.cancel_requested_at),
  };
}

function mapAction(row: Record<string, unknown>): EarnVaultWithdrawalRequestActionRow {
  return {
    ...(row as unknown as EarnVaultWithdrawalRequestActionRow),
    last_valid_block_height: String(row.last_valid_block_height),
  };
}

function releaseCreatedAt(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return timestampInputSchema.parse(value);
}

function mapWalletBuild(row: Record<string, unknown>): EarnWalletWithdrawalRequestTransactionRow {
  return {
    ...(row as unknown as EarnWalletWithdrawalRequestTransactionRow),
    release_created_at: releaseCreatedAt(row.release_created_at),
    custody_wallet_id: (row.custody_wallet_id as string | null | undefined) ?? null,
    fee_mode: (row.fee_mode ?? (row.fee_payer ? "partner" : "wallet")) as
      | "wallet"
      | "partner"
      | "sponsored",
    mechanism: (row.mechanism ?? "solver_queue") as EarnVaultWithdrawalMechanism,
    share_decimals: row.share_decimals == null ? null : Number(row.share_decimals),
    asset_decimals: row.asset_decimals == null ? null : Number(row.asset_decimals),
    discount_bps: row.discount_bps == null ? null : Number(row.discount_bps),
    maturity_timestamp: row.maturity_timestamp == null ? null : String(row.maturity_timestamp),
    deadline_timestamp: row.deadline_timestamp == null ? null : String(row.deadline_timestamp),
    last_valid_block_height: String(row.last_valid_block_height),
  };
}

const UNPROVEN_CREATE_SQL = `(
  nonce IS NULL AND creation_timestamp IS NULL
  AND (provider_state_observed = FALSE
    OR (provider_state_observed IS NULL AND status = 'creating'))
)`;

async function findRequestByClientRequestId(
  db: DatabaseExecutor,
  organizationId: string,
  clientRequestId: string
): Promise<EarnVaultWithdrawalRequestRow | null> {
  const row = await db
    .prepare(
      `SELECT * FROM earn_vault_withdrawal_requests
        WHERE organization_id = ? AND client_request_id = ?`
    )
    .bind(organizationId, clientRequestId)
    .first<Record<string, unknown>>();
  return row ? mapRequest(row) : null;
}

async function getActionByClientRequestId(
  db: DatabaseExecutor,
  organizationId: string,
  clientRequestId: string
): Promise<EarnVaultWithdrawalRequestActionRow | null> {
  const row = await db
    .prepare(
      `SELECT * FROM earn_vault_withdrawal_request_actions
        WHERE organization_id = ? AND client_request_id = ?`
    )
    .bind(organizationId, clientRequestId)
    .first<Record<string, unknown>>();
  return row ? mapAction(row) : null;
}

function assertFingerprint(row: { idempotency_fingerprint: string }, fingerprint: string): void {
  if (row.idempotency_fingerprint !== fingerprint) {
    throw conflict("Idempotency key already used with different request payload");
  }
}

/** A finalized broad release ends local occupancy, without assigning old history an outcome. */
async function findBlockingRecordedRequest(
  db: DatabaseExecutor,
  input: {
    environment: SdpEnvironment;
    requestAddress: string;
    mechanism?: EarnVaultWithdrawalMechanism;
  }
): Promise<{ id: string } | null> {
  return db.queryOne<{ id: string }>(
    `SELECT request.id FROM earn_vault_withdrawal_requests request
     WHERE request.environment = ? AND request.request_address = ? AND request.status <> 'failed'
       AND (? = 'solver_queue' OR request.mechanism = 'solver_queue'
         OR (request.status NOT IN (${sqlLiteralList(EARN_CLOSED_VAULT_WITHDRAWAL_REQUEST_STATUSES)}) AND NOT EXISTS (
           SELECT 1 FROM earn_wallet_withdrawal_request_transactions release
           WHERE ${CURRENT_REDEMPTION_RELEASE_COVERS_REQUEST_SQL}
             AND release.release_finalized_at IS NOT NULL
         ))) LIMIT 1`,
    [input.environment, input.requestAddress, input.mechanism ?? "solver_queue"]
  );
}

async function guardSignedParRequestBuild(
  tx: DatabaseExecutor,
  input: CreateSignedQueuedWithdrawalRequestInput
): Promise<void> {
  if (input.mechanism !== "operator_redemption" || input.walletTransactionId === undefined) return;
  const stored = await tx.queryOne(
    `SELECT * FROM earn_wallet_withdrawal_request_transactions
     WHERE id = ? AND organization_id = ? FOR UPDATE`,
    [input.walletTransactionId, input.organizationId]
  );
  const build = stored === null ? null : mapWalletBuild(stored);
  if (
    build === null ||
    build.action !== "request" ||
    build.mechanism !== input.mechanism ||
    build.project_id !== input.projectId ||
    build.environment !== input.environment ||
    build.provider !== input.provider ||
    build.owner_address !== input.ownerAddress ||
    (build.custody_wallet_id ?? null) !== (input.custodyWalletId ?? null) ||
    build.vault_address !== input.vaultAddress ||
    build.request_address !== input.requestAddress ||
    build.token_mint !== input.tokenMint ||
    build.share_mint !== input.shareMint ||
    build.intermediate_mint !== (input.intermediateMint ?? null) ||
    build.shares !== input.shares ||
    build.quoted_assets !== input.quotedAssets ||
    build.intermediate_amount !== (input.intermediateAmount ?? null) ||
    build.share_decimals !== input.shareDecimals ||
    build.asset_decimals !== input.assetDecimals ||
    build.last_valid_block_height !== input.lastValidBlockHeight ||
    build.id !== input.pdaLeaseToken ||
    (build.position_id !== null
      ? build.position_id !== input.positionId
      : build.strategy_id == null || input.discoveredPosition?.strategyId !== build.strategy_id)
  )
    throw conflict("Signed redemption does not match its canonical build");
  // The chain read may predate a concurrent release. A fresh financial-row
  // timestamp must never turn that old build into a new redemption cycle.
  if (
    await isQueuedBuildFencedByCurrentRedemptionReleaseWithin(tx, {
      organizationId: input.organizationId,
      environment: input.environment,
      transactionId: build.id,
    })
  )
    throw conflict("This signed redemption predates a current redemption release", {
      reason: "redemption_release_fenced",
    });
}

async function releaseTerminalRequestAddressLease(
  tx: DatabaseExecutor,
  request: EarnVaultWithdrawalRequestRow,
  status: EarnVaultWithdrawalRequestStatus
): Promise<void> {
  if (request.mechanism === "operator_redemption" && isClosedVaultWithdrawalRequestStatus(status)) {
    // Hastra reuses one owner-derived PDA with no cycle nonce. Keep a
    // database-side embargo after terminal chain truth so another API
    // path cannot reserve it immediately. The adapter independently
    // proves >200 finalized block heights, which remains authoritative
    // across a chain halt; this five-minute fence closes local races.
    await tx
      .prepare(
        `UPDATE earn_vault_withdrawal_request_pda_leases
                  SET occupied = FALSE,
                      expires_at = sdp_format_timestamp(now() + INTERVAL '5 minutes'),
                      reuse_not_before = sdp_format_timestamp(now() + INTERVAL '5 minutes'),
                      last_valid_block_height = NULL
                WHERE environment = ? AND request_address = ?
                  AND lease_token = ? AND occupied`
      )
      .bind(request.environment, request.request_address, request.id)
      .run();
  } else if (status === "failed") {
    await tx
      .prepare(
        `DELETE FROM earn_vault_withdrawal_request_pda_leases
                WHERE environment = ? AND request_address = ?
                  AND lease_token = ? AND occupied`
      )
      .bind(request.environment, request.request_address, request.id)
      .run();
  }
}

// A concurrent indexer may win the status transition before a finalized
// receipt arrives. Save late evidence only for the matching closing signature.
async function recordRequestBalances(
  tx: DatabaseExecutor,
  input: Parameters<EarnVaultWithdrawalRequestsRepository["advanceRequest"]>[0]
) {
  if (
    input.unitsBefore === undefined &&
    input.receiptSlot === undefined &&
    input.closingSlot === undefined
  )
    return;
  await tx.execute(
    `INSERT INTO earn_request_balances AS stored
       (request_id, organization_id, environment, units_before, receipt_slot, closing_slot)
     SELECT id, organization_id, environment, ?, ?, ?
       FROM earn_vault_withdrawal_requests
      WHERE id = ? AND organization_id = ?
        AND (?::bigint IS NULL OR (closing_signature = ?
             AND status IN (${sqlLiteralList(EARN_CLOSED_VAULT_WITHDRAWAL_REQUEST_STATUSES)})))
     ON CONFLICT (request_id) DO UPDATE
        SET units_before = COALESCE(stored.units_before, EXCLUDED.units_before),
            receipt_slot = COALESCE(stored.receipt_slot, EXCLUDED.receipt_slot),
            closing_slot = COALESCE(stored.closing_slot, EXCLUDED.closing_slot)
      WHERE stored.status = 'active'
        AND ((stored.units_before IS NULL AND EXCLUDED.units_before IS NOT NULL)
          OR (stored.receipt_slot IS NULL AND EXCLUDED.receipt_slot IS NOT NULL)
          OR (stored.closing_slot IS NULL AND EXCLUDED.closing_slot IS NOT NULL))`,
    [
      input.unitsBefore ?? null,
      input.receiptSlot ?? null,
      input.closingSlot ?? null,
      input.withdrawalRequestId,
      input.organizationId,
      input.closingSlot ?? null,
      input.closingSignature ?? null,
    ]
  );
}

async function isRequestFinancialWriteFenced(
  tx: DatabaseExecutor,
  input: { organizationId: string; withdrawalRequestId: string }
): Promise<boolean> {
  const request = await tx.queryOne<EarnVaultWithdrawalRequestRow>(
    `SELECT * FROM earn_vault_withdrawal_requests WHERE id = ? AND organization_id = ?`,
    [input.withdrawalRequestId, input.organizationId]
  );
  return request !== null && lockAndCheckCurrentRedemptionFence(tx, request);
}

async function lockAndCheckCurrentRedemptionFence(
  tx: DatabaseExecutor,
  request: {
    id: string;
    organization_id: string;
    environment: SdpEnvironment;
    mechanism: EarnVaultWithdrawalMechanism;
    request_address: string;
  }
): Promise<boolean> {
  if (request.mechanism !== "operator_redemption") return false;
  await lockQueuedWithdrawalKey(tx, "pda", `${request.environment}:${request.request_address}`);
  return isRequestFencedByCurrentRedemptionReleaseWithin(tx, {
    organizationId: request.organization_id,
    environment: request.environment,
    withdrawalRequestId: request.id,
  });
}

async function lockQueuedWithdrawalKey(
  db: DatabaseExecutor,
  scope: "client" | "pda",
  key: string
): Promise<void> {
  // Keep caller-controlled idempotency hashes in a different PostgreSQL lock
  // namespace from provider PDA hashes. Every request then has one stable lock
  // order (client -> PDA), even if the two strings have the same 32-bit hash.
  const namespace = scope === "client" ? 1 : 2;
  await db
    .prepare("SELECT pg_advisory_xact_lock(?::int, hashtext(?))")
    .bind(namespace, key)
    .first();
}

async function consumeWalletBuild(
  db: DatabaseExecutor,
  transactionId: string | undefined,
  organizationId: string,
  actionId: string
): Promise<void> {
  if (!transactionId) return;
  const build = await db
    .prepare(
      `SELECT id, consumed_action_id, action
         FROM earn_wallet_withdrawal_request_transactions
        WHERE id = ? AND organization_id = ?
        FOR UPDATE`
    )
    .bind(transactionId, organizationId)
    .first<{
      id: string;
      consumed_action_id: string | null;
      action: EarnVaultWithdrawalRequestActionKind;
    }>();
  if (!build) throw new Error(`Missing queued withdrawal build ${transactionId}`);
  if (build.consumed_action_id !== null && build.consumed_action_id !== actionId) {
    throw conflict("This transaction was already submitted under a different idempotency key");
  }
  const changed = await db
    .prepare(
      `UPDATE earn_wallet_withdrawal_request_transactions
          SET consumed_action_id = ?, consumed_at = sdp_iso_now(), updated_at = sdp_iso_now()
        WHERE id = ? AND consumed_action_id IS NULL`
    )
    .bind(actionId, transactionId)
    .run();
  if (changed !== 1 && build.consumed_action_id === null) {
    throw new Error(`Queued withdrawal build ${transactionId} was consumed concurrently`);
  }
  if (build.action === "request") {
    await db
      .prepare(
        "UPDATE earn_vault_withdrawal_request_reservations SET custody_held = FALSE WHERE id = ? AND custody_held"
      )
      .bind(build.id)
      .run();
    await db
      .prepare(`DELETE FROM earn_vault_withdrawal_request_reservations WHERE id = ?`)
      .bind(build.id)
      .run();
  }
}

/**
 * Convert a transient builder lease into the public chain identity's durable
 * occupancy claim. The claim is shared rather than tenant-scoped because a
 * deterministic PDA cannot be reused by another organization merely because
 * RLS hides the first organization's request row.
 */
async function promoteRequestAddressLease(
  db: DatabaseExecutor,
  request: {
    id: string;
    environment: SdpEnvironment;
    requestAddress: string;
    expectedLeaseToken: string;
    recoverFinalizedWalletBuild: boolean;
  }
): Promise<void> {
  if (request.recoverFinalizedWalletBuild) {
    // This records an already-finalized owner action, never a fresh spend.
    // Do not replace another durable request, even if RLS hides its tenant.
    const recovered = await db
      .prepare(
        `INSERT INTO earn_vault_withdrawal_request_pda_leases (
           environment, request_address, lease_token, expires_at, occupied
         ) VALUES (?, ?, ?, '9999-12-31T23:59:59.999Z', TRUE)
         ON CONFLICT (environment, request_address) DO UPDATE SET
           lease_token = EXCLUDED.lease_token,
           expires_at = EXCLUDED.expires_at,
           last_valid_block_height = NULL, occupied = TRUE
         WHERE NOT earn_vault_withdrawal_request_pda_leases.occupied
         RETURNING lease_token`
      )
      .bind(request.environment, request.requestAddress, request.id)
      .first<{ lease_token: string }>();
    if (recovered?.lease_token !== request.id) throw new QueuedWithdrawalLeaseConflictError();
    return;
  }
  // Unreadable lease expiries cannot prove that the builder still holds the lease.
  const promoted = await db
    .prepare(
      `UPDATE earn_vault_withdrawal_request_pda_leases
          SET lease_token = ?, custody_held = FALSE, expires_at = '9999-12-31T23:59:59.999Z',
              last_valid_block_height = NULL, occupied = TRUE
        WHERE environment = ? AND request_address = ?
          AND lease_token = ? AND NOT occupied
          AND sdp_try_parse_timestamp(expires_at) > now()
        RETURNING lease_token`
    )
    .bind(request.id, request.environment, request.requestAddress, request.expectedLeaseToken)
    .first<{ lease_token: string }>();
  if (promoted?.lease_token !== request.id) {
    throw new QueuedWithdrawalLeaseConflictError();
  }
}

/** Free the address an unsigned build reserves, its reservation first as every writer locks them. */
export async function releaseWalletBuildAddress(
  tx: DatabaseExecutor,
  buildId: string
): Promise<void> {
  await tx.execute(
    `WITH released AS (
       DELETE FROM earn_vault_withdrawal_request_reservations WHERE id = ?
       RETURNING id, environment, request_address
     )
     DELETE FROM earn_vault_withdrawal_request_pda_leases lease USING released
      WHERE lease.environment = released.environment
        AND lease.request_address = released.request_address
        AND lease.lease_token = released.id AND NOT lease.occupied`,
    [buildId]
  );
}

/**
 * Let a newer custody review have the address an unsubmitted one reserves. Only SDP could have
 * signed the older build, so it can't land once its review is superseded. An owner-signed build
 * keeps its address, because those bytes may already be out.
 */
async function takeOverWalletBuildAddress(
  tx: DatabaseExecutor,
  input: CreateWalletQueuedTransactionInput
): Promise<void> {
  if (input.supersede === undefined || !input.custodyWalletId) return;
  const held = await tx.queryOne<{ id: string }>(
    `SELECT build.id FROM earn_vault_withdrawal_request_pda_leases lease
       JOIN earn_wallet_withdrawal_request_transactions build ON build.id = lease.lease_token
      WHERE lease.environment = ? AND lease.request_address = ?
        AND NOT lease.occupied AND NOT lease.custody_held
        AND build.organization_id = ? AND build.project_id = ? AND build.custody_wallet_id = ?`,
    [
      input.environment,
      input.requestAddress,
      input.organizationId,
      input.projectId,
      input.custodyWalletId,
    ]
  );
  if (held !== null && (await input.supersede(tx, input, held.id)))
    await releaseWalletBuildAddress(tx, held.id);
}

/**
 * Hastra's owner-derived request address sits out a reuse embargo after every
 * close, so its conflicts tell the owner to wait instead of naming the lease.
 */
function requestAddressConflict(
  mechanism: EarnVaultWithdrawalMechanism | undefined,
  state: "recorded" | "leased",
  queueMessage: string
): ReturnType<typeof conflict> {
  if (mechanism !== "operator_redemption") return conflict(queueMessage);
  return conflict(
    state === "recorded"
      ? "This wallet's previous redemption request is still closing. Try again in a few minutes."
      : "Another redemption request from this wallet was just prepared or closed. Try again in a few minutes."
  );
}

/**
 * Persist a fulfilled queued withdrawal's payout as one idempotent
 * earn_movements row, in the same transaction that moved the request to
 * `fulfilled`. Mirrors the read-side projection field for field — including
 * `created_at` = settlement time — so the ledger row and the synthetic
 * fallback for pre-persistence history render identically. The request owns
 * payout uniqueness: a solver transaction can fulfill several requests.
 *
 * `token_amount_settled` guards zero payouts to NULL: the movement CHECK (and
 * 0103's semantics) treat zero as "payout not observed", never a stated fact.
 *
 * `owner_address` follows the ledger's exactly-one-of signer rule (0070): it
 * is bound only for wallet fulfillments, whose owner-scoped ledger
 * reads and earned aggregates filter on it. A custody fulfillment keeps it
 * NULL — setting both would activate the wallet claim foreign key
 * against a custody position row that has no owner address. Either way the
 * payout's destination is recorded in destination_address.
 */

async function recordFulfilledQueueMovement(
  tx: DatabaseExecutor,
  request: EarnVaultWithdrawalRequestRow
): Promise<void> {
  if (!request.closing_signature) return;
  const settledAt = request.fulfilled_at ?? request.updated_at;
  const ownerAddress = request.custody_wallet_id ? null : request.owner_address;
  const quantity = fulfilledQueueQuantity(request);
  await tx
    .prepare(
      `INSERT INTO earn_movements (
         id, organization_id, project_id, environment, provider,
         execution_model, direction, position_id,
         status, confirmed_at, settled_at,
         denomination, amount_requested, amount_settled, token_amount_settled,
         custody_wallet_id, owner_address, vault_address, source_address, destination_address,
         provider_reference, signature,
         request_id, idempotency_fingerprint, provider_data, withdrawal_request_id,
         created_by, initiated_by_key_id,
         creates_share_account, share_ata_rent_funder, unknown_signature_observed_at,
         created_at, updated_at
       ) VALUES (
         ?, ?, ?, ?, ?,
         'vault_direct', 'withdrawal', ?,
         'finalized', ?, ?,
         ?, ?, ?, CASE WHEN ? ~ '[1-9]' THEN ? ELSE NULL END,
         ?, ?, ?, NULL, ?,
         ?, ?,
         ?, ?, ?::jsonb, ?,
         ?, ?,
         FALSE, NULL, NULL,
         ?, ?
       )
       ON CONFLICT (id) DO NOTHING`
    )
    .bind(
      queuedFulfillmentMovementId(request.id),
      request.organization_id,
      request.project_id,
      request.environment,
      request.provider,
      request.position_id,
      settledAt,
      settledAt,
      quantity.denomination,
      quantity.amount,
      quantity.amount,
      request.assets_paid,
      request.assets_paid,
      request.custody_wallet_id,
      ownerAddress,
      request.vault_address,
      request.owner_address,
      fulfilledQueueReference(request.creation_signature),
      request.closing_signature,
      null,
      request.idempotency_fingerprint,
      JSON.stringify({
        observation:
          request.mechanism === "operator_redemption"
            ? "provider_operator_redemption"
            : "provider_solver_fulfillment",
        withdrawalRequestId: request.id,
        requestAddress: request.request_address,
        nonce: request.nonce,
      }),
      request.id,
      request.created_by,
      request.initiated_by_key_id,
      settledAt,
      request.updated_at
    )
    .run();
}

export function createPostgresEarnVaultWithdrawalRequestsRepository(
  db: AppDb
): EarnVaultWithdrawalRequestsRepository {
  return {
    ...createCurrentRedemptionReleaseRepository(db),
    async findOpenRedemptionRequest(input) {
      const row = await db.queryOne(
        `SELECT request.* FROM earn_vault_withdrawal_requests request
         WHERE request.organization_id = ? AND request.project_id = ? AND request.environment = ?
           AND request.position_id = ? AND request.owner_address = ?
           AND request.custody_wallet_id IS NOT DISTINCT FROM ?
           AND request.mechanism = 'operator_redemption' AND request.creation_signature = ?
           AND request.status NOT IN (${sqlLiteralList(EARN_TERMINAL_VAULT_WITHDRAWAL_REQUEST_STATUSES)})
           AND NOT EXISTS (
             SELECT 1 FROM earn_wallet_withdrawal_request_transactions release
             WHERE ${CURRENT_REDEMPTION_RELEASE_COVERS_REQUEST_SQL}
               AND release.release_finalized_at IS NOT NULL
           )`,
        [
          input.organizationId,
          input.projectId,
          input.environment,
          input.positionId,
          input.ownerAddress,
          input.custodyWalletId,
          input.creationSignature,
        ]
      );
      return row === null ? null : mapRequest(row);
    },
    async acquireRequestReservation(input) {
      await db.transaction(async (executor) => {
        const tx = asTransactionalClient(executor);
        const mechanism = input.mechanism ?? "solver_queue";
        const expiresAt = timestampInputSchema.parse(input.expiresAt);
        await tx
          .prepare(
            `DELETE FROM earn_vault_withdrawal_request_reservations
              WHERE environment = ? AND request_address = ?
                AND sdp_try_parse_timestamp(expires_at) <= now()`
          )
          .bind(input.environment, input.requestAddress)
          .run();
        const recorded = await findBlockingRecordedRequest(tx, input);
        if (recorded) {
          throw requestAddressConflict(
            mechanism,
            "recorded",
            "A queued withdrawal already uses this provider request address"
          );
        }
        const lease = await tx
          .prepare(
            `INSERT INTO earn_vault_withdrawal_request_pda_leases (
               environment, request_address, lease_token, expires_at,
               last_valid_block_height
             ) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (environment, request_address) DO UPDATE SET
               lease_token = EXCLUDED.lease_token,
               expires_at = EXCLUDED.expires_at,
               last_valid_block_height = EXCLUDED.last_valid_block_height
             WHERE NOT earn_vault_withdrawal_request_pda_leases.occupied
               AND sdp_try_parse_timestamp(earn_vault_withdrawal_request_pda_leases.reuse_not_before) <= now()
               AND sdp_try_parse_timestamp(earn_vault_withdrawal_request_pda_leases.expires_at) <= now()
             RETURNING lease_token`
          )
          .bind(
            input.environment,
            input.requestAddress,
            input.id,
            expiresAt,
            input.lastValidBlockHeight ?? null
          )
          .first<{ lease_token: string }>();
        if (!lease || lease.lease_token !== input.id) {
          throw requestAddressConflict(
            mechanism,
            "leased",
            "Another queued withdrawal build is already reserving this provider nonce; retry shortly"
          );
        }
        const inserted = await tx
          .prepare(
            `INSERT INTO earn_vault_withdrawal_request_reservations (
               id, organization_id, project_id, environment, provider,
               vault_address, owner_address, request_address, client_request_id,
               idempotency_fingerprint, expires_at, last_valid_block_height
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             RETURNING id`
          )
          .bind(
            input.id,
            input.organizationId,
            input.projectId,
            input.environment,
            input.provider,
            input.vaultAddress,
            input.ownerAddress,
            input.requestAddress,
            input.clientRequestId,
            input.idempotencyFingerprint,
            expiresAt,
            input.lastValidBlockHeight ?? null
          )
          .first<{ id: string }>();
        if (!inserted) throw new Error("Failed to record queued withdrawal reservation");
      });
    },

    async releaseRequestReservation(params) {
      await db.transaction(async (executor) => {
        const tx = asTransactionalClient(executor);
        await tx
          .prepare(
            `DELETE FROM earn_vault_withdrawal_request_reservations
              WHERE id = ? AND organization_id = ?`
          )
          .bind(params.id, params.organizationId)
          .run();
        await tx
          .prepare(
            `DELETE FROM earn_vault_withdrawal_request_pda_leases
              WHERE lease_token = ? AND NOT occupied`
          )
          .bind(params.id)
          .run();
      });
    },

    async getById(params) {
      const row = await db
        .prepare(
          `SELECT *, ${PAYOUT_MOVEMENT_ID_SQL}, ${cancelRequestedAtSql()}
             FROM earn_vault_withdrawal_requests
            WHERE id = ? AND organization_id = ? AND environment = ?`
        )
        .bind(params.withdrawalRequestId, params.organizationId, params.environment)
        .first<Record<string, unknown>>();
      return row ? mapReadRequest(row) : null;
    },

    async getByAddress(params) {
      const row = await db
        .prepare(
          `SELECT * FROM earn_vault_withdrawal_requests
            WHERE environment = ? AND provider = ? AND request_address = ?
              AND status NOT IN (${sqlLiteralList(EARN_TERMINAL_VAULT_WITHDRAWAL_REQUEST_STATUSES)})
            ORDER BY created_at DESC, id DESC
            LIMIT 1`
        )
        .bind(params.environment, params.provider, params.requestAddress)
        .first<Record<string, unknown>>();
      return row ? mapRequest(row) : null;
    },

    async getByIds(params) {
      if (params.withdrawalRequestIds.length === 0) return [];
      const rows = await db
        .prepare(
          `SELECT *, ${PAYOUT_MOVEMENT_ID_SQL}, ${cancelRequestedAtSql()}
             FROM earn_vault_withdrawal_requests
         WHERE organization_id = ? AND project_id = ? AND environment = ?
           AND id = ANY(?::text[])`
        )
        .bind(
          params.organizationId,
          params.projectId,
          params.environment,
          params.withdrawalRequestIds
        )
        .all<Record<string, unknown>>();
      return (rows.results ?? []).map(mapReadRequest);
    },

    async list(params) {
      const conditions = ["organization_id = ?", "environment = ?"];
      const bindings: unknown[] = [params.organizationId, params.environment];
      if (params.projectId !== undefined) {
        conditions.push("project_id = ?");
        bindings.push(params.projectId);
      }
      if (params.custodyWalletIds !== undefined) {
        if (params.custodyWalletIds.length === 0) return { rows: [], hasMore: false };
        conditions.push("custody_wallet_id = ANY (?::text[])");
        bindings.push([...params.custodyWalletIds]);
      }
      if (params.walletOnly) {
        conditions.push("custody_wallet_id IS NULL");
      }
      if (params.ownerAddress !== undefined) {
        conditions.push("owner_address = ?");
        bindings.push(params.ownerAddress);
      }
      if (params.status !== undefined) {
        conditions.push("status = ?");
        bindings.push(params.status);
      }
      if (params.settled !== undefined) {
        conditions.push(
          params.settled
            ? `status IN (${sqlLiteralList(EARN_TERMINAL_VAULT_WITHDRAWAL_REQUEST_STATUSES)})`
            : `status IN (${sqlLiteralList(EARN_OPEN_VAULT_WITHDRAWAL_REQUEST_STATUSES)})
               AND NOT ${FINALIZED_CURRENT_REDEMPTION_RELEASE_COVERS_REQUEST_SQL}`
        );
      }
      if (params.before !== undefined) {
        conditions.push("(created_at, id) < (?, ?)");
        bindings.push(params.before.createdAt, params.before.id);
      }
      bindings.push(params.limit + 1);
      const result = await db
        .prepare(
          `SELECT * FROM earn_vault_withdrawal_requests request
            WHERE ${conditions.join(" AND ")}
            ORDER BY created_at DESC, id DESC
            LIMIT ?`
        )
        .bind(...bindings)
        .all<Record<string, unknown>>();
      const rows = result.results.map(mapRequest);
      return { rows: rows.slice(0, params.limit), hasMore: rows.length > params.limit };
    },

    async createSignedRequest(input) {
      if (input.recoverFinalizedWalletBuild && !input.walletTransactionId) {
        throw new Error("Finalized build recovery requires a wallet build");
      }
      // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: idempotency, PDA ownership, and request/action persistence must commit atomically.
      return db.transaction(async (executor) => {
        const tx = asTransactionalClient(executor);
        await lockQueuedWithdrawalKey(
          tx,
          "client",
          `${input.organizationId}:${input.clientRequestId}`
        );
        await lockQueuedWithdrawalKey(tx, "pda", `${input.environment}:${input.requestAddress}`);
        const existing = await findRequestByClientRequestId(
          tx,
          input.organizationId,
          input.clientRequestId
        );
        if (existing) {
          assertFingerprint(existing, input.idempotencyFingerprint);
          if (existing.project_id !== input.projectId) {
            throw conflict("Idempotency key already used with different request payload");
          }
          const action = await getActionByClientRequestId(
            tx,
            input.organizationId,
            input.clientRequestId
          );
          if (
            !action ||
            action.withdrawal_request_id !== existing.id ||
            action.action !== "request" ||
            action.project_id !== input.projectId
          ) {
            throw new Error(`Queued withdrawal ${existing.id} has no matching request action`);
          }
          await consumeWalletBuild(tx, input.walletTransactionId, input.organizationId, action.id);
          return { request: existing, action, replayed: true };
        }

        const recordedAddress = await findBlockingRecordedRequest(tx, input);
        if (recordedAddress) {
          throw requestAddressConflict(
            input.mechanism,
            "recorded",
            "A queued withdrawal already uses this provider request address"
          );
        }

        await guardSignedParRequestBuild(tx, input);

        const positionId = input.discoveredPosition
          ? (await claimDiscoveredStrategyPosition(input.discoveredPosition, executor)).id
          : input.positionId;
        const requestRow = await tx
          .prepare(
            `INSERT INTO earn_vault_withdrawal_requests (
               id, organization_id, project_id, environment, provider, position_id,
               custody_wallet_id, owner_address, vault_address, token_mint, share_mint,
               request_address, status, provider_state_observed, mechanism, shares, quoted_assets,
               share_decimals, asset_decimals, intermediate_mint, intermediate_amount,
               discount_bps, maturity_timestamp, deadline_timestamp,
               client_request_id, idempotency_fingerprint, creation_signature,
               created_by, initiated_by_key_id, created_at
             ) VALUES (
               ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'creating', FALSE, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
               to_char(timezone('UTC', clock_timestamp()), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
             )
             RETURNING *`
          )
          .bind(
            input.requestId,
            input.organizationId,
            input.projectId,
            input.environment,
            input.provider,
            positionId,
            input.custodyWalletId ?? null,
            input.ownerAddress,
            input.vaultAddress,
            input.tokenMint,
            input.shareMint,
            input.requestAddress,
            input.mechanism,
            input.shares,
            input.quotedAssets,
            input.shareDecimals,
            input.assetDecimals,
            input.intermediateMint ?? null,
            input.intermediateAmount ?? null,
            input.discountBps ?? null,
            input.maturityTimestamp ?? null,
            input.deadlineTimestamp ?? null,
            input.clientRequestId,
            input.idempotencyFingerprint,
            input.signature,
            input.createdBy ?? null,
            input.initiatedByKeyId ?? null
          )
          .first<Record<string, unknown>>();
        if (!requestRow) throw new Error("Failed to record queued withdrawal request");

        const actionRow = await tx
          .prepare(
            `INSERT INTO earn_vault_withdrawal_request_actions (
               id, organization_id, project_id, environment, withdrawal_request_id,
               action, status, signature, signed_transaction, last_valid_block_height,
               client_request_id, idempotency_fingerprint, created_by, initiated_by_key_id,
               confirmed_at, settled_at
             ) VALUES (?, ?, ?, ?, ?, 'request', ?, ?, ?, ?, ?, ?, ?, ?,
                       CASE WHEN ? THEN sdp_iso_now() ELSE NULL END,
                       CASE WHEN ? THEN sdp_iso_now() ELSE NULL END)
             RETURNING *`
          )
          .bind(
            input.actionId,
            input.organizationId,
            input.projectId,
            input.environment,
            input.requestId,
            input.chainFinalized ? "finalized" : "requested",
            input.signature,
            input.signedTransaction,
            input.lastValidBlockHeight,
            input.clientRequestId,
            input.idempotencyFingerprint,
            input.createdBy ?? null,
            input.initiatedByKeyId ?? null,
            input.chainFinalized === true,
            input.chainFinalized === true
          )
          .first<Record<string, unknown>>();
        if (!actionRow) throw new Error("Failed to record queued withdrawal request action");
        await consumeWalletBuild(
          tx,
          input.walletTransactionId,
          input.organizationId,
          input.actionId
        );
        await promoteRequestAddressLease(tx, {
          id: input.requestId,
          environment: input.environment,
          requestAddress: input.requestAddress,
          expectedLeaseToken: input.pdaLeaseToken,
          recoverFinalizedWalletBuild: input.recoverFinalizedWalletBuild === true,
        });
        return { request: mapRequest(requestRow), action: mapAction(actionRow), replayed: false };
      });
    },

    async createSignedCancel(input) {
      // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: replay, build consumption, and request/action CAS must remain one atomic transaction.
      return db.transaction(async (executor) => {
        const tx = asTransactionalClient(executor);
        await lockQueuedWithdrawalKey(
          tx,
          "client",
          `${input.organizationId}:${input.clientRequestId}`
        );
        const built = input.walletTransactionId
          ? await tx
              .prepare(
                `SELECT *
                   FROM earn_wallet_withdrawal_request_transactions
                  WHERE id = ? AND organization_id = ? FOR UPDATE`
              )
              .bind(input.walletTransactionId, input.organizationId)
              .first<Record<string, unknown>>()
          : null;
        if (input.walletTransactionId && !built) {
          throw new Error(`Missing queued withdrawal build ${input.walletTransactionId}`);
        }
        const existingAction = await getActionByClientRequestId(
          tx,
          input.organizationId,
          input.clientRequestId
        );
        if (existingAction) {
          assertFingerprint(existingAction, input.idempotencyFingerprint);
          if (
            existingAction.withdrawal_request_id !== input.withdrawalRequestId ||
            existingAction.action !== "cancel"
          ) {
            throw conflict("Idempotency key already used with different request payload");
          }
          await consumeWalletBuild(
            tx,
            input.walletTransactionId,
            input.organizationId,
            existingAction.id
          );
          const request = await tx
            .prepare(
              `SELECT * FROM earn_vault_withdrawal_requests
                WHERE id = ? AND organization_id = ?`
            )
            .bind(input.withdrawalRequestId, input.organizationId)
            .first<Record<string, unknown>>();
          if (!request) throw new Error(`Missing queued withdrawal ${input.withdrawalRequestId}`);
          return { request: mapRequest(request), action: existingAction, replayed: true };
        }

        if (await isRequestFinancialWriteFenced(tx, input))
          throw conflict("Historical redemption is fenced by a current release");
        if (built?.consumed_action_id != null)
          throw conflict(
            "This transaction was already submitted under a different idempotency key"
          );
        const locked = await tx
          .prepare(
            `SELECT * FROM earn_vault_withdrawal_requests
              WHERE id = ? AND organization_id = ? AND environment = ?
              FOR UPDATE`
          )
          .bind(input.withdrawalRequestId, input.organizationId, input.environment)
          .first<Record<string, unknown>>();
        if (!locked) throw new Error(`Missing queued withdrawal ${input.withdrawalRequestId}`);
        const request = mapRequest(locked);
        if (
          locked.async_cancel_build_id != null &&
          locked.async_cancel_build_id !== input.walletTransactionId
        )
          throw conflict("Another custody operation owns this withdrawal recovery");
        const finalizedRecovery =
          input.recoverFinalizedWalletBuild === true &&
          request.status === "cancelled" &&
          request.closing_signature === input.signature;
        if (finalizedRecovery) {
          const build = built === null ? null : mapWalletBuild(built);
          if (
            build === null ||
            build.operation_only !== true ||
            build.action !== "cancel" ||
            build.mechanism !== "solver_queue" ||
            build.organization_id !== input.organizationId ||
            build.project_id !== input.projectId ||
            build.environment !== input.environment ||
            build.withdrawal_request_id !== request.id ||
            build.position_id !== request.position_id ||
            build.provider !== request.provider ||
            build.custody_wallet_id !== request.custody_wallet_id ||
            build.owner_address !== request.owner_address ||
            build.vault_address !== request.vault_address ||
            build.request_address !== request.request_address ||
            build.token_mint !== request.token_mint ||
            build.share_mint !== request.share_mint ||
            build.last_valid_block_height !== input.lastValidBlockHeight ||
            request.project_id !== input.projectId
          )
            throw conflict("Finalized escrow recovery does not match its canonical build");
        }
        const chainFinalized = finalizedRecovery || input.chainFinalized === true;
        const cancelFromStatus = EARN_VAULT_WITHDRAWAL_CANCELLABLE_STATUS[request.mechanism];
        if (!finalizedRecovery && request.status !== cancelFromStatus) {
          throw conflict(
            `Queued withdrawal cannot be cancelled while status is ${request.status}`,
            request.closing_signature !== null &&
              isClosedVaultWithdrawalRequestStatus(request.status)
              ? { reason: "withdrawal_recovery_unavailable" }
              : undefined
          );
        }

        const actionRow = await tx
          .prepare(
            `INSERT INTO earn_vault_withdrawal_request_actions (
               id, organization_id, project_id, environment, withdrawal_request_id,
               action, status, signature, signed_transaction, last_valid_block_height,
               client_request_id, idempotency_fingerprint, created_by, initiated_by_key_id,
               settled_at, confirmed_at
             ) VALUES (?, ?, ?, ?, ?, 'cancel', ?, ?, ?, ?, ?, ?, ?, ?,
                       CASE WHEN ? THEN sdp_iso_now() ELSE NULL END,
                       CASE WHEN ? THEN sdp_iso_now() ELSE NULL END)
             RETURNING *`
          )
          .bind(
            input.actionId,
            input.organizationId,
            input.projectId,
            input.environment,
            input.withdrawalRequestId,
            chainFinalized ? "finalized" : "requested",
            input.signature,
            input.signedTransaction,
            input.lastValidBlockHeight,
            input.clientRequestId,
            input.idempotencyFingerprint,
            input.createdBy ?? null,
            input.initiatedByKeyId ?? null,
            chainFinalized,
            chainFinalized
          )
          .first<Record<string, unknown>>();
        if (!actionRow) throw new Error("Failed to record queued withdrawal cancellation");
        if (locked.async_cancel_build_id != null)
          await tx
            .prepare(
              "UPDATE earn_vault_withdrawal_requests SET async_cancel_build_id = NULL WHERE id = ? AND async_cancel_build_id = ?"
            )
            .bind(input.withdrawalRequestId, input.walletTransactionId)
            .run();
        if (finalizedRecovery) {
          const recovered = await tx
            .prepare(
              `UPDATE earn_vault_withdrawal_requests SET cancel_signature = ?, updated_at = sdp_iso_now()
               WHERE id = ? AND organization_id = ? AND status = 'cancelled'
                 AND closing_signature = ? RETURNING *`
            )
            .bind(input.signature, request.id, input.organizationId, input.signature)
            .first<Record<string, unknown>>();
          if (recovered === null) throw conflict("Finalized withdrawal recovery changed");
          await consumeWalletBuild(
            tx,
            input.walletTransactionId,
            input.organizationId,
            input.actionId
          );
          return { request: mapRequest(recovered), action: mapAction(actionRow), replayed: false };
        }
        const updated = await tx
          .prepare(
            `UPDATE earn_vault_withdrawal_requests
                SET status = 'cancelling', cancel_signature = ?,
                    failure_reason = NULL, next_check_at = NULL,
                    updated_at = sdp_iso_now()
              WHERE id = ? AND organization_id = ? AND status = ?
              RETURNING *`
          )
          .bind(input.signature, input.withdrawalRequestId, input.organizationId, cancelFromStatus)
          .first<Record<string, unknown>>();
        if (!updated) throw conflict("Queued withdrawal status changed before cancellation");
        await consumeWalletBuild(
          tx,
          input.walletTransactionId,
          input.organizationId,
          input.actionId
        );
        return { request: mapRequest(updated), action: mapAction(actionRow), replayed: false };
      });
    },

    async getActionByClientRequestId(params) {
      return getActionByClientRequestId(db, params.organizationId, params.clientRequestId);
    },

    async advanceAction(input) {
      const sources = EARN_VAULT_WITHDRAWAL_ACTION_TRANSITIONS[input.toStatus];
      if (sources.length === 0) return null;
      const nowConfirmed = input.toStatus === "confirmed" || input.toStatus === "finalized";
      const row = await db
        .prepare(
          `UPDATE earn_vault_withdrawal_request_actions
              SET status = ?,
                  failure_reason = CASE WHEN ? = 'failed' THEN ? ELSE NULL END,
                  confirmed_at = CASE WHEN ? THEN COALESCE(confirmed_at, sdp_iso_now()) ELSE NULL END,
                  settled_at = CASE WHEN ? = 'finalized' THEN sdp_iso_now() ELSE NULL END,
                  unknown_signature_observed_at = NULL,
                  absent_creation_observed_at = NULL,
                  updated_at = sdp_iso_now()
            WHERE id = ? AND organization_id = ? AND status = ANY (?::text[])
            RETURNING *`
        )
        .bind(
          input.toStatus,
          input.toStatus,
          input.failureReason ?? null,
          nowConfirmed,
          input.toStatus,
          input.actionId,
          input.organizationId,
          [...sources]
        )
        .first<Record<string, unknown>>();
      return row ? mapAction(row) : null;
    },

    async failActionAndRecoverRequest(input) {
      // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: action failure and mechanism-specific request recovery must commit atomically.
      return db.transaction(async (executor) => {
        const tx = asTransactionalClient(executor);
        const identity = await tx.queryOne<EarnVaultWithdrawalRequestRow>(
          `SELECT request.* FROM earn_vault_withdrawal_requests request
           JOIN earn_vault_withdrawal_request_actions action ON action.withdrawal_request_id = request.id
             AND action.organization_id = request.organization_id
           WHERE action.id = ? AND action.organization_id = ?`,
          [input.actionId, input.organizationId]
        );
        if (identity !== null && (await lockAndCheckCurrentRedemptionFence(tx, identity)))
          return null;
        const actionRow = await tx
          .prepare(
            `UPDATE earn_vault_withdrawal_request_actions
                SET status = 'failed', failure_code = ?, failure_reason = ?,
                    confirmed_at = NULL, settled_at = NULL,
                    unknown_signature_observed_at = NULL,
                    absent_creation_observed_at = NULL,
                    updated_at = sdp_iso_now()
              WHERE id = ? AND organization_id = ?
                AND status = ANY (?::text[])
              RETURNING *`
          )
          .bind(input.failureCode, input.failureReason, input.actionId, input.organizationId, [
            ...EARN_VAULT_WITHDRAWAL_ACTION_TRANSITIONS.failed,
          ])
          .first<Record<string, unknown>>();
        if (!actionRow) return null;
        const action = mapAction(actionRow);
        const requestIdentity = await tx
          .prepare(
            `SELECT mechanism FROM earn_vault_withdrawal_requests
              WHERE id = ? AND organization_id = ?`
          )
          .bind(action.withdrawal_request_id, input.organizationId)
          .first<{ mechanism: EarnVaultWithdrawalMechanism }>();
        if (!requestIdentity) {
          throw new Error(`Missing queued withdrawal ${action.withdrawal_request_id}`);
        }
        const requestStatus =
          action.action === "request"
            ? "failed"
            : requestIdentity.mechanism === "operator_redemption"
              ? "pending"
              : "expired_cancelable";
        const requestRow = await tx
          .prepare(
            `UPDATE earn_vault_withdrawal_requests
                SET status = ?,
                    nonce = COALESCE(?, nonce),
                    creation_timestamp = COALESCE(?, creation_timestamp),
                    quoted_assets = COALESCE(?, quoted_assets),
                    maturity_timestamp = COALESCE(?, maturity_timestamp),
                    deadline_timestamp = COALESCE(?, deadline_timestamp),
                    failure_code = ?,
                    failure_reason = CASE WHEN ? = 'failed' THEN ? ELSE NULL END,
                    last_index_error = ?,
                    next_check_at = NULL,
                    updated_at = sdp_iso_now()
              WHERE id = ? AND organization_id = ?
                AND status = ANY (?::text[])
                AND (? <> 'failed' OR ${UNPROVEN_CREATE_SQL})
              RETURNING *`
          )
          .bind(
            requestStatus,
            input.nonce ?? null,
            input.creationTimestamp ?? null,
            input.quotedAssets ?? null,
            input.maturityTimestamp ?? null,
            input.deadlineTimestamp ?? null,
            action.action === "request" ? action.failure_code : null,
            requestStatus,
            action.action === "request" ? input.failureReason : null,
            input.lastIndexError ?? null,
            action.withdrawal_request_id,
            input.organizationId,
            action.action === "cancel"
              ? [...EARN_VAULT_WITHDRAWAL_REQUEST_TRANSITIONS[requestStatus], "cancelling"]
              : [...EARN_VAULT_WITHDRAWAL_REQUEST_TRANSITIONS[requestStatus]],
            requestStatus
          )
          .first<Record<string, unknown>>();
        if (!requestRow) {
          if (action.action === "cancel") {
            const terminalRow = await tx
              .prepare(
                `SELECT * FROM earn_vault_withdrawal_requests
                  WHERE id = ? AND organization_id = ?
                    AND status IN (${sqlLiteralList(EARN_TERMINAL_VAULT_WITHDRAWAL_REQUEST_STATUSES)})
                  FOR UPDATE`
              )
              .bind(action.withdrawal_request_id, input.organizationId)
              .first<Record<string, unknown>>();
            if (terminalRow) {
              return { action, request: mapRequest(terminalRow) };
            }
          }
          throw new Error(
            `Queued withdrawal ${action.withdrawal_request_id} changed before action failure recovery`
          );
        }
        const request = mapRequest(requestRow);
        if (action.action === "request") {
          await tx
            .prepare(
              `DELETE FROM earn_vault_withdrawal_request_pda_leases
                WHERE environment = ? AND request_address = ?
                  AND lease_token = ? AND occupied`
            )
            .bind(request.environment, request.request_address, request.id)
            .run();
        }
        return { action, request };
      });
    },

    async observeExpiredUnknownSignature(input) {
      // Older revisions only observed the status cache. They must not count
      // toward a create's stronger, corroborated transaction-absence proof.
      const column =
        input.evidence === "absent_creation"
          ? "absent_creation_observed_at"
          : "unknown_signature_observed_at";
      const first = await db
        .prepare(
          `UPDATE earn_vault_withdrawal_request_actions
              SET ${column} = sdp_iso_now(),
                  updated_at = sdp_iso_now()
            WHERE id = ? AND organization_id = ? AND status = ANY (?::text[])
              AND ${column} IS NULL
            RETURNING id`
        )
        .bind(input.actionId, input.organizationId, [
          ...EARN_VAULT_WITHDRAWAL_ACTION_TRANSITIONS.failed,
        ])
        .first<{ id: string }>();
      if (first) return "first";
      const existing = await db
        .prepare(
          `SELECT ${column} AS observed_at,
                  ${column}::timestamptz <=
                    clock_timestamp() - INTERVAL '30 seconds' AS old_enough
             FROM earn_vault_withdrawal_request_actions
            WHERE id = ? AND organization_id = ? AND status = ANY (?::text[])`
        )
        .bind(input.actionId, input.organizationId, [
          ...EARN_VAULT_WITHDRAWAL_ACTION_TRANSITIONS.failed,
        ])
        .first<{ observed_at: string | null; old_enough: boolean }>();
      if (!existing?.observed_at) return "gone";
      return existing.old_enough ? "repeat" : "first";
    },

    async advanceRequest(input) {
      const sources = EARN_VAULT_WITHDRAWAL_REQUEST_TRANSITIONS[input.toStatus];
      if (sources.length === 0) return null;
      const nextCheckAt = input.nextCheckAt ?? null;
      return db.transaction(async (executor) => {
        const tx = asTransactionalClient(executor);
        if (await isRequestFinancialWriteFenced(tx, input)) return null;
        const row = await tx
          .prepare(
            `UPDATE earn_vault_withdrawal_requests
              SET status = ?,
                  nonce = COALESCE(?, nonce),
                  creation_timestamp = COALESCE(?, creation_timestamp),
                  quoted_assets = COALESCE(?, quoted_assets),
                  maturity_timestamp = COALESCE(?, maturity_timestamp),
                  deadline_timestamp = COALESCE(?, deadline_timestamp),
                  closing_signature = COALESCE(?, closing_signature),
                  assets_paid = CASE WHEN ? = 'fulfilled' THEN ? ELSE NULL END,
                  failure_reason = CASE WHEN ? = 'failed' THEN ? ELSE NULL END,
                  last_index_error = ?,
                  fulfilled_at = CASE WHEN ? = 'fulfilled'
                    THEN COALESCE(?, fulfilled_at, sdp_iso_now()) ELSE NULL END,
                  cancelled_at = CASE WHEN ? = 'cancelled'
                    THEN COALESCE(?, cancelled_at, sdp_iso_now()) ELSE NULL END,
                  next_check_at = CASE
                    WHEN ? IN (${sqlLiteralList(EARN_TERMINAL_VAULT_WITHDRAWAL_REQUEST_STATUSES)}) THEN NULL
                    WHEN ?::text IS NULL THEN next_check_at
                    ELSE ?
                  END,
                  updated_at = sdp_iso_now()
            WHERE id = ? AND organization_id = ? AND status = ANY (?::text[])
              AND (? <> 'failed' OR ${UNPROVEN_CREATE_SQL})
              AND (? NOT IN (${sqlLiteralList(EARN_LIVE_VAULT_WITHDRAWAL_REQUEST_STATUSES)}) OR NOT EXISTS (
                SELECT 1 FROM earn_vault_withdrawal_request_actions action
                 WHERE action.withdrawal_request_id = earn_vault_withdrawal_requests.id
                   AND action.action = 'cancel'
                   AND action.status IN (${sqlLiteralList(EARN_IN_FLIGHT_VAULT_WITHDRAWAL_ACTION_STATUSES)})
              ))
            RETURNING *`
          )
          .bind(
            input.toStatus,
            input.nonce ?? null,
            input.creationTimestamp ?? null,
            input.quotedAssets ?? null,
            input.maturityTimestamp ?? null,
            input.deadlineTimestamp ?? null,
            input.closingSignature ?? null,
            input.toStatus,
            input.assetsPaid ?? null,
            input.toStatus,
            input.failureReason ?? null,
            input.lastIndexError ?? null,
            input.toStatus,
            input.fulfilledAt ?? null,
            input.toStatus,
            input.cancelledAt ?? null,
            input.toStatus,
            nextCheckAt,
            nextCheckAt,
            input.withdrawalRequestId,
            input.organizationId,
            [...sources],
            input.toStatus,
            input.toStatus
          )
          .first<Record<string, unknown>>();
        await recordRequestBalances(tx, input);
        if (!row) return null;
        const request = mapRequest(row);
        if (input.toStatus === "fulfilled") {
          // The payout belongs in the ONE authoritative ledger
          // (earn_movements), not only in this table's projection: every
          // consumer — /v1/transactions first — reads earn_movements directly.
          // Keyed by the request id and carrying the closing signature, the
          // insert replays as a no-op. Several requests may share one
          // closing transaction signature.
          await recordFulfilledQueueMovement(tx, request);
        }
        if (input.toStatus === "cancelled") {
          // A cancellation refills the wallet after hydration observed an
          // empty holding: escrowed shares come back from a solver queue, and
          // an operator redemption leaves its intermediate behind. Reopening
          // and bumping the position here makes that stale close CAS fail.
          await tx
            .prepare(
              `UPDATE earn_positions
                  SET closed_at = NULL, updated_at = sdp_iso_now()
                WHERE id = ? AND organization_id = ?`
            )
            .bind(request.position_id, request.organization_id)
            .run();
        }
        await releaseTerminalRequestAddressLease(tx, request, input.toStatus);
        return request;
      });
    },

    async recordIndexError(input) {
      await db
        .prepare(
          `UPDATE earn_vault_withdrawal_requests
              SET last_index_error = ?,
                  next_check_at = CASE
                    WHEN next_check_at IS NULL OR next_check_at < ? THEN ?
                    ELSE next_check_at
                  END,
                  updated_at = sdp_iso_now()
            WHERE id = ?`
        )
        .bind(input.error.slice(0, 500), input.retryAt, input.retryAt, input.withdrawalRequestId)
        .run();
    },

    async readRecoveryObservations(rows) {
      const snapshot = await readEarnRecoveryObservations(db, "withdrawal_action", rows);
      return { ...snapshot, rows: snapshot.rows.map(mapAction) };
    },

    async claimRecoveryObservations(rows, leaseSeconds) {
      const claimed = await claimSelectedEarnObservations(
        db,
        "withdrawal_action",
        rows,
        leaseSeconds
      );
      return { rows: claimed.rows.map(mapAction), token: claimed.token };
    },

    async scheduleDueObservations(environment, limit) {
      const claimed = await scheduleEarnObservations(db, "withdrawal_action", environment, limit);
      return { rows: claimed.rows.map(mapAction), scanned: claimed.scanned, token: claimed.token };
    },

    async claimUnsettledActions({ environment, limit }) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 256) {
        throw new Error("Queued withdrawal action claim limit must be from 1 to 256");
      }
      const result = await db
        .prepare(
          // Recovery may legitimately leave an action submitted after its
          // parent request already reached PDA/closing-event terminal truth
          // (a cancel that lost the race to a solver fulfillment). Such an
          // action is settled history, not open work: reclaiming it would
          // push it into signature reconciliation on every sweep forever,
          // eventually starving new recovery out of the bounded batch.
          `WITH candidates AS MATERIALIZED (
             SELECT action.id
               FROM earn_vault_withdrawal_request_actions action
              INNER JOIN earn_vault_withdrawal_requests request
                 ON request.id = action.withdrawal_request_id
              WHERE action.status IN (${sqlLiteralList(EARN_IN_FLIGHT_VAULT_WITHDRAWAL_ACTION_STATUSES)})
                AND request.status NOT IN (${sqlLiteralList(EARN_TERMINAL_VAULT_WITHDRAWAL_REQUEST_STATUSES)})
                AND NOT ${FINALIZED_CURRENT_REDEMPTION_RELEASE_COVERS_REQUEST_SQL}
                AND action.environment = ?
              ORDER BY COALESCE(action.last_checked_at, action.updated_at), action.id
              LIMIT ?
               FOR UPDATE OF action SKIP LOCKED
            )
            UPDATE earn_vault_withdrawal_request_actions action
               SET last_checked_at = sdp_iso_now()
              FROM candidates
             WHERE action.id = candidates.id
             RETURNING action.*`
        )
        .bind(environment, limit)
        .all<Record<string, unknown>>();
      return result.results.map(mapAction);
    },

    async claimOpenRequests({ environment, limit }) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 256) {
        throw new Error("Queued withdrawal request claim limit must be from 1 to 256");
      }
      const result = await db
        .prepare(
          `WITH candidates AS MATERIALIZED (
             SELECT request.id
               FROM earn_vault_withdrawal_requests request
              WHERE request.status IN (${sqlLiteralList(EARN_OPEN_VAULT_WITHDRAWAL_REQUEST_STATUSES)})
                AND NOT ${FINALIZED_CURRENT_REDEMPTION_RELEASE_COVERS_REQUEST_SQL}
                AND request.environment = ?
                AND COALESCE(request.next_check_at, request.updated_at) <= sdp_iso_now()
                AND EXISTS (
                  SELECT 1 FROM earn_vault_withdrawal_request_actions action
                   WHERE action.withdrawal_request_id = request.id
                     AND action.action = 'request'
                     AND action.status IN (${sqlLiteralList(EARN_LANDED_VAULT_WITHDRAWAL_ACTION_STATUSES)})
                )
              ORDER BY COALESCE(request.next_check_at, request.updated_at), request.id
              LIMIT ?
              FOR UPDATE SKIP LOCKED
           )
           UPDATE earn_vault_withdrawal_requests request
              SET last_checked_at = sdp_iso_now(),
                  next_check_at = ?
             FROM candidates
            WHERE request.id = candidates.id
            RETURNING request.*`
        )
        .bind(environment, limit, new Date(Date.now() + 2 * 60_000).toISOString())
        .all<Record<string, unknown>>();
      return result.results.map(mapRequest);
    },

    async cleanupExpiredReservations({ environment }) {
      // An unreadable deadline never proves that a reservation can be removed.
      return db.transaction(async (executor) => {
        const tx = asTransactionalClient(executor);
        const result = await tx
          .prepare(
            `DELETE FROM earn_vault_withdrawal_request_reservations
              WHERE environment = ?
                AND last_valid_block_height IS NULL AND sdp_try_parse_timestamp(expires_at) <= now()`
          )
          .bind(environment)
          .run();
        await tx
          .prepare(
            `DELETE FROM earn_vault_withdrawal_request_pda_leases
              WHERE environment = ?
                AND NOT occupied
                AND sdp_try_parse_timestamp(reuse_not_before) <= now()
                AND last_valid_block_height IS NULL AND sdp_try_parse_timestamp(expires_at) <= now()`
          )
          .bind(environment)
          .run();
        return result;
      });
    },

    async hasUnconsumedWalletBuilds(params) {
      const row = await db
        .prepare(
          `SELECT 1 AS present FROM earn_wallet_withdrawal_request_transactions b
            JOIN earn_vault_withdrawal_request_reservations r ON r.id = b.id
            WHERE b.environment = ? AND b.consumed_action_id IS NULL
            LIMIT 1`
        )
        .bind(params.environment)
        .first<{ present: number }>();
      return row !== null;
    },

    async cleanupExpiredWalletBuilds(params) {
      return db.transaction(async (executor) => {
        const tx = asTransactionalClient(executor);
        // Both expiry and async preparation lock the reservation before the PDA lease.
        // A separate statement rechecks custody ownership after the locks have been acquired.
        const candidates = await tx.queryMany<{ id: string }>(
          `SELECT r.id FROM earn_vault_withdrawal_request_reservations r
           JOIN earn_wallet_withdrawal_request_transactions b ON b.id = r.id
           WHERE b.environment = ? AND NOT r.custody_held AND b.consumed_action_id IS NULL AND b.last_valid_block_height < ?
           ORDER BY r.id FOR UPDATE OF r SKIP LOCKED`,
          [params.environment, params.currentBlockHeight]
        );
        if (candidates.length === 0) return 0;
        const expired = await tx
          .prepare(
            `DELETE FROM earn_vault_withdrawal_request_reservations r
              USING earn_wallet_withdrawal_request_transactions b
              WHERE r.id = b.id AND b.environment = ?
                AND r.id = ANY(?::text[])
                AND b.consumed_action_id IS NULL AND b.last_valid_block_height < ?
                -- An execution the custody provider owns still works from its
                -- build: no block height protects the nonce while the provider
                -- holds it, so its approval window does, and the build (and
                -- the PDA lease it holds) survives until the execution ends.
                AND NOT EXISTS (
                  SELECT 1
                    FROM custody_async_transactions execution
                    JOIN operation_attempts attempt
                          ON attempt.id = execution.external_id
                        AND attempt.organization_id = execution.organization_id
                        AND attempt.project_id = execution.project_id
                        AND attempt.environment = execution.environment
                    WHERE attempt.build_ref ->> 'kind' = 'earn.queued_transaction'
                      AND attempt.build_ref ->> 'id' = b.id
                      AND execution.status NOT IN (${sqlLiteralList(CUSTODY_ASYNC_ENDED_STATUSES)}) AND execution.verification_status <> 'failed'
                )
              RETURNING r.id`
          )
          .bind(
            params.environment,
            candidates.map((row) => row.id),
            params.currentBlockHeight
          )
          .all<{ id: string }>();
        const ids = expired.results.map((row) => row.id);
        if (ids.length > 0) {
          await tx
            .prepare(
              `DELETE FROM earn_vault_withdrawal_request_pda_leases
                WHERE lease_token = ANY (?::text[]) AND NOT occupied`
            )
            .bind(ids)
            .run();
        }
        return ids.length;
      });
    },

    async createWalletTransaction(input) {
      // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: shared PDA lease acquisition and durable build persistence must remain one atomic transaction.
      return db.transaction(async (executor) => {
        const tx = asTransactionalClient(executor);
        if (input.action === "request") {
          if (input.currentBlockHeight === undefined) {
            throw new Error("Current block height is required for a queued request build");
          }
          // The older review's operation is locked before any hold, as dispatch locks them.
          await takeOverWalletBuildAddress(tx, input);
          await tx
            .prepare(
              `DELETE FROM earn_vault_withdrawal_request_reservations
                WHERE environment = ? AND request_address = ?
                  AND last_valid_block_height < ?`
            )
            .bind(input.environment, input.requestAddress, input.currentBlockHeight)
            .run();
          const recorded = await findBlockingRecordedRequest(tx, input);
          if (recorded) {
            throw requestAddressConflict(
              input.mechanism,
              "recorded",
              "A queued withdrawal already uses this provider request address"
            );
          }
          const leaseExpiresAt =
            input.reservationExpiresAt === undefined
              ? new Date(Date.now() + 86_400_000).toISOString()
              : timestampInputSchema.parse(input.reservationExpiresAt);
          const lease = await tx
            .prepare(
              `INSERT INTO earn_vault_withdrawal_request_pda_leases (
                 environment, request_address, lease_token, expires_at,
                 last_valid_block_height
               ) VALUES (?, ?, ?, ?, ?)
               ON CONFLICT (environment, request_address) DO UPDATE SET
                 lease_token = EXCLUDED.lease_token,
                 expires_at = EXCLUDED.expires_at,
                 last_valid_block_height = EXCLUDED.last_valid_block_height
               WHERE NOT earn_vault_withdrawal_request_pda_leases.occupied
                 AND sdp_try_parse_timestamp(earn_vault_withdrawal_request_pda_leases.reuse_not_before) <= now()
                 AND (
                   sdp_try_parse_timestamp(earn_vault_withdrawal_request_pda_leases.expires_at) <= now()
                   OR earn_vault_withdrawal_request_pda_leases.last_valid_block_height < ?
                 )
               RETURNING lease_token`
            )
            .bind(
              input.environment,
              input.requestAddress,
              input.id,
              leaseExpiresAt,
              input.lastValidBlockHeight,
              input.currentBlockHeight
            )
            .first<{ lease_token: string }>();
          if (!lease || lease.lease_token !== input.id) {
            throw requestAddressConflict(
              input.mechanism,
              "leased",
              "Another queued withdrawal build already reserves this provider nonce; retry after it lands or expires"
            );
          }
          const reservation = await tx
            .prepare(
              `INSERT INTO earn_vault_withdrawal_request_reservations (
                 id, organization_id, project_id, environment, provider,
                 vault_address, owner_address, request_address, client_request_id,
                 idempotency_fingerprint, expires_at, last_valid_block_height
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               RETURNING id`
            )
            .bind(
              input.id,
              input.organizationId,
              input.projectId,
              input.environment,
              input.provider,
              input.vaultAddress,
              input.ownerAddress,
              input.requestAddress,
              input.id,
              input.id,
              leaseExpiresAt,
              input.lastValidBlockHeight
            )
            .first<{ id: string }>();
          if (!reservation) {
            throw new Error("Failed to record queued wallet withdrawal reservation");
          }
        }
        const row = await tx
          .prepare(
            `INSERT INTO earn_wallet_withdrawal_request_transactions (
             id, organization_id, project_id, environment, provider, position_id,
             withdrawal_request_id, action, mechanism, owner_address, vault_address, token_mint,
             share_mint, request_address, shares, quoted_assets, share_decimals,
             asset_decimals, intermediate_mint, intermediate_amount,
             discount_bps, maturity_timestamp, deadline_timestamp,
             fee_payer, unsigned_transaction, last_valid_block_height,
             created_by, initiated_by_key_id, custody_wallet_id, fee_mode, strategy_id, operation_only, release_amount, release_creation_signature, release_created_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
             to_char(timezone('UTC', clock_timestamp()), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
           ON CONFLICT DO NOTHING
           RETURNING *`
          )
          .bind(
            input.id,
            input.organizationId,
            input.projectId,
            input.environment,
            input.provider,
            input.positionId ?? null,
            input.withdrawalRequestId ?? null,
            input.action,
            input.mechanism ?? "solver_queue",
            input.ownerAddress,
            input.vaultAddress,
            input.tokenMint,
            input.shareMint,
            input.requestAddress,
            input.shares ?? null,
            input.quotedAssets ?? null,
            input.shareDecimals ?? null,
            input.assetDecimals ?? null,
            input.intermediateMint ?? null,
            input.intermediateAmount ?? null,
            input.discountBps ?? null,
            input.maturityTimestamp ?? null,
            input.deadlineTimestamp ?? null,
            input.feePayer ?? null,
            input.unsignedTransaction,
            input.lastValidBlockHeight,
            input.createdBy ?? null,
            input.initiatedByKeyId ?? null,
            input.custodyWalletId ?? null,
            input.feeMode ?? (input.feePayer ? "partner" : "wallet"),
            input.strategyId ?? null,
            input.operationOnly ?? false,
            input.releaseAmount ?? null,
            input.releaseCreationSignature ?? null,
            input.releaseCreatedAt ?? null
          )
          .first<Record<string, unknown>>();
        if (row) return mapWalletBuild(row);
        throw conflict("Queued wallet transaction id or provider nonce is already in use");
      });
    },

    async getWalletTransaction(params) {
      const row = await db
        .prepare(
          `SELECT * FROM earn_wallet_withdrawal_request_transactions
            WHERE id = ? AND organization_id = ?`
        )
        .bind(params.transactionId, params.organizationId)
        .first<Record<string, unknown>>();
      return row ? mapWalletBuild(row) : null;
    },
  };
}

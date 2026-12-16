import { PAYMENT_TRANSFER_ID_PREFIX } from "@sdp/payments/ramps/shared";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { CustodyProvider } from "@sdp/types/custody";
import type { CustodyProposalProviderPhase } from "@sdp/types/custody-proposals";
import type {
  PaymentTransferStatus,
  PaymentTransferType,
  RampTransferSettlement,
  RampTransferTransitionId,
  RampTransferType,
} from "@sdp/types/payments";
import type { PersistedRampProviderId, RampProviderId } from "@sdp/types/provider-access";
import type { PaymentTransactionKind } from "@sdp/types/unified-transactions";

import type { MoneyPrincipal } from "@/lib/money-principal";

export type PaymentTransferDirection = "inbound" | "outbound";
type PaymentTransferDeliveryMode = "hosted" | "manual_instructions" | "session_widget";

export interface PaymentTransferRow {
  id: string;
  organization_id: string;
  project_id: string;
  custody_wallet_id: string | null;
  wallet_id: string;
  counterparty_id: string | null;
  counterparty_display_name?: string | null;
  source_address: string | null;
  destination_address: string | null;
  token: string;
  amount: string | null;
  memo: string | null;
  type: PaymentTransferType;
  kind: PaymentTransactionKind;
  direction: PaymentTransferDirection;
  status: PaymentTransferStatus;
  /** A retired provider's historical row reads too; writes take a live `RampProviderId`. */
  provider: PersistedRampProviderId | null;
  provider_reference: string | null;
  /** MoonPay's canonical top-level updatedAt for the currently bound transaction. */
  provider_observed_at: string | null;
  delivery_mode: PaymentTransferDeliveryMode | null;
  fiat_currency: string | null;
  fiat_amount: string | null;
  ramps_memo: Record<string, string>;
  provider_data: Record<string, unknown>;
  signature: string | null;
  serialized_tx: string | null;
  signed_transaction: string | null;
  /** NUMERIC in Postgres, read as a string so uint64 round-trips exactly. */
  last_valid_block_height: string | null;
  submission_started_at: string | null;
  slot: number | null;
  block_time: string | null;
  fee: number | null;
  error: string | null;
  initiated_by_key_id: string | null;
  /** Effective authority at creation, never inferred from the audit key/user id. */
  initiated_by_principal: MoneyPrincipal | null;
  idempotency_key: string | null;
  idempotency_fingerprint: string | null;
  confirmed_at: string | null;
  finalization_last_polled_at: string | null;
  /** The sending request's audit intent while it is open; whoever closes it clears it. */
  audit_intent_id: string | null;
  created_at: string;
  updated_at: string;
  /**
   * The instruction a row observed on chain records (ADR 0015): a recorded deposit, or a
   * payment request's settlement. Null for a transfer SDP made, which owns its whole transaction.
   */
  recorded_movement: RecordedMovement | null;
  /** The transfer's custody proposal, read in the same statement; null when it proposes none. */
  proposal: {
    provider: CustodyProvider;
    phase: CustodyProposalProviderPhase;
    providerStatus: string | null;
    providerSubStatus: string | null;
  } | null;
}

/** A transfer row the repository has proven is a ramp transfer. */
export type RampPaymentTransferRow = PaymentTransferRow & { type: RampTransferType };

export type FireblocksPaymentTransferRow = PaymentTransferRow & {
  proposal: NonNullable<PaymentTransferRow["proposal"]> & { provider: "fireblocks" };
};

/** A transfer row the repository has proven carries the signed submission saved before its send. */
export type SignedSubmissionTransferRow = PaymentTransferRow & {
  signature: string;
  signed_transaction: string;
  last_valid_block_height: string;
};

export function generatePaymentTransferId(): string {
  return `${PAYMENT_TRANSFER_ID_PREFIX}${crypto.randomUUID()}`;
}

export type ConfirmedTransferPollVerdict = {
  transferId: string;
  organizationId: string;
} & ({ finalized: true; slot: number } | { finalized: false; slot: null });

/** One instruction of a transaction: `instruction`, or an inner one under it. */
export interface RecordedMovement {
  instruction_index: number;
  inner_instruction_index: number | null;
}

/** A payment request's inbound movement, verified at one outer instruction of its transaction. */
export interface RecordObservedInboundInput {
  organizationId: string;
  projectId: string;
  custodyWalletId: string;
  walletId: string;
  destinationAddress: string;
  token: string;
  /** Null when a fee the mint withheld cannot be known. */
  amount: string | null;
  signature: string;
  instructionIndex: number;
  slot: number;
  /** The block time; null records the current time. */
  occurredAt: string | null;
}

export interface CreatePaymentTransferInput {
  /** Server-generated transfer id reserved before an external provider call. */
  id: string;
  organizationId: string;
  projectId: string;
  custodyWalletId: string;
  walletId: string;
  counterpartyId: string | null;
  sourceAddress: string | null;
  destinationAddress: string | null;
  token: string;
  amount: string | null;
  memo: string | null;
  type: PaymentTransferType;
  direction: PaymentTransferDirection;
  status: PaymentTransferStatus;
  provider: RampProviderId | null;
  providerReference: string | null;
  deliveryMode: PaymentTransferDeliveryMode | null;
  fiatCurrency: string | null;
  fiatAmount: string | null;
  rampsMemo?: Record<string, string>;
  providerData: Record<string, unknown>;
  serializedTx: string | null;
  signature: string | null;
  slot: number | null;
  /** The network fee the source wallet pays, in lamports, when known at creation. */
  fee?: number | null;
  initiatedByKeyId: string | null;
  /** Server-authenticated identity; absent on historical or observation-only records. */
  initiatedByPrincipal?: MoneyPrincipal | null;
  idempotencyKey?: string | null;
  idempotencyFingerprint?: string | null;
  /**
   * The custody proposal a proposing wallet's transfer carries. It is written in the same
   * statement as the transfer, so a transfer that proposes never exists without its proposal.
   */
  custodyProposal: { provider: CustodyProvider; binding: Record<string, unknown> } | null;
}

export interface UpdatePaymentTransferInput {
  transferId: string;
  organizationId?: string;
  projectId?: string;
  /** Timeout CAS: only an unsigned row with no submission start may match. */
  requireUnsigned?: true;
  expectedStatus?: PaymentTransferStatus;
  /** Guard a missing-provider verdict against a concurrent acknowledgement. */
  expectedProviderReference?: string | null;
  status?: PaymentTransferStatus;
  signature?: string | null;
  serializedTx?: string | null;
  slot?: number | null;
  blockTime?: string | null;
  fee?: number | null;
  amount?: string | null;
  fiatAmount?: string | null;
  providerReference?: string | null;
  deliveryMode?: PaymentTransferDeliveryMode | null;
  providerData?: Record<string, unknown>;
  error?: string | null;
  updatedAt: string;
  /** Expiry CAS: a request that started submission wins over a stale failure. */
  requireUnstarted?: true;
}

/** Row fields a guarded status change may write alongside the status. */
interface TransferStatusChangeFields {
  sourceAddress?: string | null;
  destinationAddress?: string | null;
  signature?: string | null;
  serializedTx?: string | null;
  slot?: number | null;
  blockTime?: string | null;
  fee?: number | null;
  amount?: string | null;
  fiatAmount?: string | null;
  deliveryMode?: PaymentTransferDeliveryMode | null;
  providerData?: Record<string, unknown>;
  error?: string | null;
}

export interface RampTransferTransitionInput extends TransferStatusChangeFields {
  transferId: string;
  organizationId: string;
  projectId: string;
  transition: RampTransferTransitionId;
  /** MoonPay observations compare this timestamp only for the bound reference. */
  providerObservation?: { reference: string; observedAt: string };
  /** Chain verdict must still match the provider observation and row signature it checked. */
  deliveryEvidence?: { providerSettlement: Record<string, unknown>; signature: string };
  /** Untimed providers may claim completion evidence once, never replace it by redelivery. */
  providerSettlementUnclaimed?: boolean;
  providerSettlementMissingSignature?: boolean;
  /** Matches only while `updated_at` still holds this value: a write decided on a read refuses a row that moved since. */
  expectedUpdatedAt?: string;
  updatedAt: string;
}

export interface ListTransfersInput {
  organizationId: string;
  projectId: string;
  custodyWalletId?: string;
  walletId?: string;
  walletAddress?: string;
  counterpartyId?: string;
  search?: string;
  token?: string;
  direction?: PaymentTransferDirection;
  statuses?: PaymentTransferStatus[];
  types?: readonly PaymentTransferType[];
  provider?: RampProviderId;
  providerReference?: string;
  createdAtFrom?: string;
  createdAtTo?: string;
  sortBy?: "amount" | "createdAt" | "status" | "updatedAt";
  sortDirection?: "asc" | "desc";
  limit: number;
  offset: number;
}

export interface ListTransfersByStatusInput {
  /** Only transfers whose project is in this environment, so one job run reads one cluster. */
  environment: SdpEnvironment;
  statuses: PaymentTransferStatus[];
  fireblocks?: boolean;
  types?: readonly PaymentTransferType[];
  /** Only rows that carry no signature yet. */
  unsigned?: true;
  createdBefore?: string;
  updatedBefore?: string;
  limit: number;
  offset?: number;
}

export interface ListTransfersResult {
  rows: PaymentTransferRow[];
  total: number;
}

type GetTransferByProviderReferenceInput = {
  provider: RampProviderId;
  providerReference: string;
} & (
  | {
      organizationId: string;
      projectId: string;
    }
  | {
      organizationId?: never;
      projectId?: never;
    }
);

export interface PaymentsRepository {
  createTransfer(input: CreatePaymentTransferInput): Promise<PaymentTransferRow | null>;
  /**
   * Claims an awaiting off-ramp row for its crypto deposit transaction through
   * the `offramp_deposit_claimed` transition. The update succeeds only while
   * the row still matches its deposit instruction and every on-chain
   * submission field is unoccupied.
   */
  updateOnchainTransferForRamp(input: {
    transferId: string;
    organizationId: string;
    projectId: string;
    custodyWalletId: string;
    walletId: string;
    sourceAddress: string;
    destinationAddress: string;
    token: string;
    amount: string;
    initiatedByKeyId: string;
    /**
     * The funding request's record key and fingerprint (HOO-1918), recorded on
     * the deposit row so a retry after the key's record expires is compared
     * like any keyed transfer; null for an unkeyed request.
     */
    idempotency: { key: string; fingerprint: string } | null;
    updatedAt: string;
  }): Promise<PaymentTransferRow | null>;
  findTransferByIdempotency(params: {
    organizationId: string;
    projectId: string;
    idempotencyKey: string;
  }): Promise<PaymentTransferRow | null>;
  /**
   * Updates a transfer's fields. An update carrying a `status` matches no ramp
   * row: ramp statuses move only through `transitionRampTransfer`.
   */
  updateTransfer(input: UpdatePaymentTransferInput): Promise<PaymentTransferRow | null>;
  persistSignedTransfer(input: {
    transferId: string;
    organizationId: string;
    projectId: string;
    signature: string;
    signedTransaction: string;
    lastValidBlockHeight: string;
    updatedAt: string;
  }): Promise<PaymentTransferRow | null>;
  /**
   * Records the audit intent a request opened for an unsent transfer, so the job
   * that settles the row can close it. Matches only a row with no signed bytes.
   */
  recordTransferAuditIntent(input: {
    transferId: string;
    organizationId: string;
    projectId: string;
    auditIntentId: string;
  }): Promise<boolean>;
  /**
   * Claims the row's open audit intent for closing: clears it while it still
   * names `auditIntentId`. Run in the ledger transaction that appends the
   * outcome, so of two closers only the first appends one.
   */
  closeTransferAuditIntent(input: {
    transferId: string;
    organizationId: string;
    projectId: string;
    auditIntentId: string;
  }): Promise<boolean>;
  markTransferSubmissionStarted(input: {
    transferId: string;
    organizationId: string;
    projectId: string;
    startedAt: string;
  }): Promise<PaymentTransferRow | null>;
  /**
   * Applies one `RAMP_TRANSFER_TRANSITIONS` entry as a compare-and-swap: the
   * row must be a ramp transfer of one of the transition's types, in one of its
   * source statuses, scoped to org/project. Returns the updated row, or null
   * when no row matched (illegal source, lost race, missing, wrong owner, or
   * not a ramp transfer of those types).
   */
  transitionRampTransfer(input: RampTransferTransitionInput): Promise<PaymentTransferRow | null>;
  /**
   * Returns a claimed off-ramp deposit to awaiting its deposit, undoing the
   * claim, only while the row holds no signed bytes, signature or submission
   * start (proof that nothing could have reached the chain) and the provider
   * has not failed the sale. Null otherwise.
   */
  releaseOfframpDepositClaim(input: {
    transferId: string;
    organizationId: string;
    projectId: string;
    updatedAt: string;
  }): Promise<PaymentTransferRow | null>;
  /**
   * Fair, cluster-scoped page of provider-settled rows awaiting chain proof.
   * A row held for a delivery mismatch waits for a new provider settlement.
   */
  listRampTransfersToVerify(params: {
    environment: SdpEnvironment;
    limit: number;
  }): Promise<PaymentTransferRow[]>;
  /**
   * Holds a settling ramp whose provider settlement the chain contradicts, so
   * the verifier stops asking about it: records `deliveryMismatch` only while
   * the row still carries the settlement the verifier judged. Returns whether
   * it held the row.
   */
  holdRampDeliveryMismatch(params: {
    transferId: string;
    providerSettlement: Record<string, unknown>;
    mismatch: Record<string, unknown>;
    updatedAt: string;
  }): Promise<boolean>;
  /** Rotate polled rows without changing their business updated_at or status. */
  markRampTransfersVerificationPolled(params: {
    transferIds: readonly string[];
    polledAt: string;
  }): Promise<void>;
  /**
   * Claims the next ramp transfer a provider status pull should ask about: never
   * polled first, then least recently polled, then oldest. Stamps
   * `provider_status_last_polled_at` in the same statement, so a concurrent sweep
   * skips the row, and leaves `updated_at` alone. A settling row whose provider
   * evidence the chain verifier already holds is left to the verifier. System-only.
   */
  claimRampTransferForStatusPull(params: {
    provider: RampProviderId;
    environments: readonly SdpEnvironment[];
    statuses: readonly PaymentTransferStatus[];
    /** Rows updated since are left to the webhooks that may still be in flight. */
    updatedBefore: string;
    /** Rows polled since are not due yet. */
    polledBefore: string;
    /** Rows quiet since before this are past their revival window. */
    updatedAfter?: string;
    polledAt: string;
  }): Promise<{ transfer: RampPaymentTransferRow; environment: SdpEnvironment } | null>;
  listTransfersByStatus(params: ListTransfersByStatusInput): Promise<PaymentTransferRow[]>;
  /**
   * Lists the processing wallet transfers whose signed submission (signature, signed bytes and
   * last valid block height) is saved, least recently updated first, leaving out Fireblocks rows,
   * which settle through their provider. System-only.
   *
   * @param params - The project environment and the page size.
   * @param params.environment - Only transfers whose project is in this environment.
   * @param params.limit - The page size.
   * @param params.custodyWalletId - Only this custody wallet's transfers (`custody_wallets.id`),
   *   for a wake on its change.
   * @returns The next page of the settlement tracker's queue.
   */
  listProcessingSignedSubmissions(params: {
    environment: SdpEnvironment;
    limit: number;
    custodyWalletId?: string;
  }): Promise<SignedSubmissionTransferRow[]>;
  /**
   * Lists the page of confirmed transfers whose finalization should be polled
   * next: least-recently-polled first (never-polled rows first), bounded to
   * rows confirmed after the given floor. System-only.
   *
   * @param params - The project environment, the confirmed_at eligibility floor, the page size,
   *   and optionally one custody wallet (`custody_wallets.id`; a wake on its change reads only
   *   its transfers).
   * @returns The next page of the finalization poll queue.
   */
  listConfirmedTransfersToPoll(params: {
    environment: SdpEnvironment;
    confirmedAfter: string;
    limit: number;
    custodyWalletId?: string;
  }): Promise<PaymentTransferRow[]>;
  /**
   * Records one finalization poll over a page of confirmed transfers in one
   * statement: rows the chain reports finalized upgrade to finalized with
   * their slot and a fresh updated_at; every polled row — finalized or not —
   * gets finalization_last_polled_at stamped, rotating it to the back of the
   * poll queue so no row can starve the ones behind it. updated_at moves only
   * on real finalization, never on a poll. Each row is guarded on still being
   * confirmed (a concurrent transition is never overwritten) and on its
   * owning organization (defense in depth). System-only.
   *
   * @param params - Every polled transfer with its owning org and the chain's
   * verdict (finalized rows carry their slot), plus the poll timestamp.
   * @returns Resolves once the batch update has been applied.
   */
  advanceConfirmedTransfers(params: {
    polled: readonly ConfirmedTransferPollVerdict[];
    updatedAt: string;
  }): Promise<void>;
  getTransferById(params: {
    transferId: string;
    organizationId: string;
    projectId: string;
  }): Promise<PaymentTransferRow | null>;
  getTransferBySignature(params: {
    signature: string;
    organizationId: string;
    projectId: string;
  }): Promise<PaymentTransferRow | null>;
  listTransfersByIds(params: {
    transferIds: string[];
    organizationId: string;
    projectId: string;
  }): Promise<PaymentTransferRow[]>;
  getTransferByProviderReference(
    params: GetTransferByProviderReferenceInput
  ): Promise<PaymentTransferRow | null>;
  getTransferProjectEnvironment(input: {
    transferId: string;
    provider: RampProviderId;
  }): Promise<SdpEnvironment | null>;
  /** Locks the transfer while a MoonPay claim or failed-attempt release is decided. Transaction only. */
  lockTransferForProvider(input: {
    transferId: string;
    provider: RampProviderId;
  }): Promise<{ transfer: PaymentTransferRow; environment: SdpEnvironment } | null>;
  /**
   * Serializes MoonPay claims and failures for one transaction id, then reads
   * its bound owner. Transaction only.
   */
  lockMoonpayTransactionOwner(transactionId: string): Promise<string | null>;
  getFailedMoonpayTransaction(transactionId: string): Promise<{
    transferId: string;
    providerObservedAt: string;
  } | null>;
  recordFailedMoonpayTransaction(input: {
    transactionId: string;
    transferId: string;
    providerObservedAt: string;
    failureReason?: string;
    settlement?: RampTransferSettlement;
  }): Promise<void>;
  /**
   * Claims a provider reference after the caller locks and checks its transfer.
   * MoonPay callers also lock the transaction id before checking its owner.
   * Failed MoonPay transaction ids cannot claim even after the reference clears.
   */
  claimProviderReference(input: {
    transferId: string;
    provider: RampProviderId;
    providerReference: string;
    environment: SdpEnvironment;
    updatedAt: string;
  }): Promise<PaymentTransferRow | null>;
  /** Clears a failed MoonPay attempt after its guarded status transition. Transaction only. */
  releaseMoonpayProviderReference(input: {
    transferId: string;
    providerReference: string | null;
    providerObservedAt: string | null;
  }): Promise<void>;
  listTransfersBySignatures(params: {
    signatures: string[];
    organizationId: string;
    projectId: string;
  }): Promise<PaymentTransferRow[]>;
  /**
   * Record an inbound movement observed at one outer instruction, or return the row already
   * recorded there (the deposit sync may have recorded it first). One row per instruction.
   * Null, recording nothing, when a transfer SDP made holds the signature.
   */
  recordObservedInbound(input: RecordObservedInboundInput): Promise<PaymentTransferRow | null>;
  listTransfers(params: ListTransfersInput): Promise<ListTransfersResult>;
}

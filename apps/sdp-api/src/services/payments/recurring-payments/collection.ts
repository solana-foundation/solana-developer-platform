import {
  firstRecurringPaymentDueAfter,
  hasRecurringPaymentAdvancedPastDueAt,
  RECURRING_PAYMENT_OPERATION_STALE_AFTER_MS,
} from "@sdp/payments/recurring-payment-lifecycle";
import { createClusterRpc } from "@sdp/rpc/factory";
import { getTransaction, type ParsedInstruction, type SolanaRpc } from "@sdp/rpc/solana";
import { assertValidAddress } from "@sdp/solana/address";
import {
  COLLECTION_ATTEMPT_STATUSES_BLOCKING_NEW_CYCLE,
  COLLECTION_ATTEMPT_STATUSES_SETTLING_TO,
  COLLECTION_ATTEMPT_STATUSES_WITH_SUBMITTED_TRANSFER,
  FAILED_COLLECTION_ATTEMPT_STATUSES,
  hasRecoverableRecurringPaymentCollection,
  isCanceledRecurringPaymentStatus,
  isCollectableRecurringPaymentStatus,
  isRecurringCollectionAttemptMetadata,
  isSuccessfulPaymentTransferStatus,
  type PaymentSubscriptionCollectionAttemptMetadata,
  type PaymentSubscriptionCollectionAttemptStatus,
  RECURRING_PAYMENT_COLLECTION_CONFIG,
  type RecurringCollectionAttemptMetadata,
  type RecurringPaymentPauseReason,
} from "@sdp/types/payments";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import {
  AccountRole,
  type Address,
  address,
  assertIsSignature,
  createNoopSigner,
  type FixedSizeCodec,
  getAddressCodec,
  getBase58Encoder,
  getConstantCodec,
  getHiddenPrefixCodec,
  getI64Codec,
  getStructCodec,
  getU64Codec,
  type Instruction,
  isInstructionForProgram,
  isInstructionWithAccounts,
  isInstructionWithData,
  isSolanaError,
  type Signature,
  SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  type SolanaError,
  unwrapSimulationError,
} from "@solana/kit";
import * as subscriptionsProgram from "@solana/subscriptions";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  TOKEN_2022_ERROR__INSUFFICIENT_FUNDS,
  TOKEN_2022_ERROR__OWNER_MISMATCH,
  TOKEN_2022_PROGRAM_ADDRESS,
} from "@solana-program/token-2022";
import { type DatabaseExecutor, getDb } from "@/db/client";
import type {
  CollectibleRecurringPaymentRow,
  PaymentRecurringPaymentRow,
  PaymentRecurringPaymentsRepository,
  RecurringPaymentCollectionCycleRow,
} from "@/db/repositories/payment-recurring-payments.repository";
import { createPostgresPaymentRecurringPaymentsRepository } from "@/db/repositories/payment-recurring-payments.repository.postgres";
import type {
  PaymentSubscriptionCollectionAttemptRow,
  PaymentSubscriptionRow,
  PaymentSubscriptionsRepository,
} from "@/db/repositories/payment-subscriptions.repository";
import { createPostgresPaymentSubscriptionsRepository } from "@/db/repositories/payment-subscriptions.repository.postgres";
import {
  generatePaymentTransferId,
  type PaymentTransferRow,
} from "@/db/repositories/payments.repository";
import { createPostgresPaymentsRepository } from "@/db/repositories/payments.repository.postgres";
import {
  createPaymentRecurringPaymentsRepository,
  createPaymentSubscriptionsRepository,
  createPaymentsRepository,
} from "@/db/repositories/repository-factory";
import {
  AppError,
  badRequest,
  conflict,
  type ErrorCode,
  internalError,
  notFound,
  solanaRpcError,
  transactionFailed,
} from "@/lib/errors";
import type { MoneyMovementRefusedError } from "@/lib/money-admission";
import { createTenantScope } from "@/lib/tenant-scope";
import { resolveSourceTokenAccountOrAta } from "@/routes/payments/token-accounts";
import { getLogger } from "@/runtime/logger";
import { logEvent } from "@/runtime/money-path-events";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import {
  RECURRING_PAYMENT_ACCOUNT_USE,
  resolveSolanaCounterpartyAccount,
} from "@/services/payments/counterparty-account-resolution";
import type { TransferSignedSubmissionStore } from "@/services/payments/signed-submission";
import { loadPaymentMint, loadPaymentMintFacts } from "@/services/payments/token-amount";
import {
  createSponsorshipFeePayment,
  resolveProjectSponsorshipScope,
} from "@/services/sponsorship.service";
import { isDefiniteSubmissionError } from "@/services/sponsorship-submission";
import type { CustodyWallet } from "@/services/stores/custody-config.store";
import type { Env } from "@/types/env";
import {
  approveSubscriptionAuthority,
  assertRecurringPaymentSourceWallet,
  canonicalAttemptSignature,
  confirmSubscriptionSignature,
  notCollectable,
  readSavedSend,
  recipientUnavailable,
  recurringPaymentErrorMessage,
  sendSubscriptionInstructions,
} from "./shared";

const COLLECTION_STALE_AFTER_MS = RECURRING_PAYMENT_OPERATION_STALE_AFTER_MS;

/** A new collection attempt id. */
function newCollectionAttemptId(): string {
  return `psca_${crypto.randomUUID()}`;
}

interface VerifiedRecurringPaymentCollection {
  attemptId: string;
  dueAt: string;
  destinationTokenAccount: Address;
  signature: Signature;
  transferId: string;
  /** End of the on-chain billing period the collection spent, from its transfer event. */
  periodEndAt: Date;
}

interface RecurringPaymentCollectionResult {
  recurringPayment: PaymentRecurringPaymentRow;
  collectionAttempt: PaymentSubscriptionCollectionAttemptRow;
  transfer: PaymentTransferRow;
}

type RecurringCollectionSource = "manual" | "automated";

function assertCollectibleRecurringPayment(
  row: PaymentRecurringPaymentRow
): asserts row is CollectibleRecurringPaymentRow {
  if (
    !isCollectableRecurringPaymentStatus(row.status) ||
    row.subscription_id === null ||
    row.next_collection_due_at === null
  ) {
    throw notCollectable(row);
  }
}

function isStaleCollectionAttempt(row: PaymentSubscriptionCollectionAttemptRow): boolean {
  return parseStoredTimestamp(row.updated_at) <= Date.now() - COLLECTION_STALE_AFTER_MS;
}

function validatedStoredCollectionSignature(input: {
  attemptId: string;
  signature: string;
  transferId: string;
}): Signature {
  try {
    assertIsSignature(input.signature);
    return input.signature;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    getLogger().error(
      {
        attempt_id: input.attemptId,
        error: recurringPaymentErrorMessage(error),
        transfer_id: input.transferId,
      },
      "Recurring payment collection stored signature is invalid"
    );
    throw internalError("Recurring payment collection has an invalid stored signature");
  }
}

function recoverableCollectionSignature(input: {
  attempt: PaymentSubscriptionCollectionAttemptRow;
  transfer: PaymentTransferRow;
}): Signature | null {
  const signature = canonicalAttemptSignature({
    attemptSignature: input.attempt.signature,
    journalSignature: input.transfer.signature,
    label: "Recurring payment collection",
  });
  return signature === null
    ? null
    : validatedStoredCollectionSignature({
        attemptId: input.attempt.id,
        signature,
        transferId: input.transfer.id,
      });
}

/** A recurring payment's attempt metadata; a direct subscription's attempt never reaches here. */
function recurringMetadataOf(
  metadata: PaymentSubscriptionCollectionAttemptMetadata
): RecurringCollectionAttemptMetadata {
  if (!isRecurringCollectionAttemptMetadata(metadata)) {
    throw internalError("A direct subscription's collection attempt reached a recurring payment");
  }
  return metadata;
}

function initialCollectionSource(
  metadata: RecurringCollectionAttemptMetadata
): RecurringCollectionSource {
  return metadata.source === "manual" || metadata.source === "automated"
    ? metadata.source
    : metadata.initialSource;
}

function initialCollectionMetadata(input: {
  recurringPaymentId: string;
  source: RecurringCollectionSource;
  initiatedByKeyId: string | null;
}): RecurringCollectionAttemptMetadata {
  return input.source === "manual"
    ? { ...input, source: "manual" }
    : { ...input, source: "automated" };
}

function retryCollectionMetadata(input: {
  metadata: RecurringCollectionAttemptMetadata;
  transferId: string | null;
  error: string;
  retryAfterAt: string;
}): RecurringCollectionAttemptMetadata {
  return {
    source: "retry",
    recurringPaymentId: input.metadata.recurringPaymentId,
    initiatedByKeyId: input.metadata.initiatedByKeyId,
    initialSource: initialCollectionSource(input.metadata),
    transferId: input.transferId,
    error: input.error,
    retryAfterAt: input.retryAfterAt,
  };
}

function linkedTransferCollectionMetadata(input: {
  metadata: RecurringCollectionAttemptMetadata;
  transferId: string;
}): RecurringCollectionAttemptMetadata {
  return {
    source: "linked_transfer",
    recurringPaymentId: input.metadata.recurringPaymentId,
    initiatedByKeyId: input.metadata.initiatedByKeyId,
    initialSource: initialCollectionSource(input.metadata),
    transferId: input.transferId,
  };
}

function createRecurringCollectionSignedSubmissionStore(input: {
  env: Env;
  attempt: PaymentSubscriptionCollectionAttemptRow;
  transfer: PaymentTransferRow;
}): TransferSignedSubmissionStore {
  let row: PaymentTransferRow | null = null;
  let submissionStarted = false;
  return {
    persistSigned: async ({ signature, signedTransaction, lastValidBlockHeight }) => {
      row = await getDb(input.env).transaction(async (tx) => {
        const paymentsRepo = createPostgresPaymentsRepository(
          tx,
          createTenantScope({
            organizationId: input.transfer.organization_id,
            projectId: input.transfer.project_id,
          })
        );
        const subscriptionsRepo = createPostgresPaymentSubscriptionsRepository(tx);
        const updatedTransfer = await paymentsRepo.persistSignedTransfer({
          transferId: input.transfer.id,
          organizationId: input.transfer.organization_id,
          projectId: input.transfer.project_id,
          signature,
          signedTransaction,
          lastValidBlockHeight,
          updatedAt: new Date().toISOString(),
        });
        if (updatedTransfer === null) {
          throw conflict("Recurring payment collection transfer changed concurrently");
        }
        const updatedAttempt = await subscriptionsRepo.updateCollectionAttempt({
          attemptId: input.attempt.id,
          organizationId: input.attempt.organization_id,
          projectId: input.attempt.project_id,
          transferId: input.transfer.id,
          signature,
          updatedAt: new Date().toISOString(),
        });
        if (updatedAttempt === null) {
          throw conflict("Recurring payment collection attempt changed concurrently");
        }
        return updatedTransfer;
      });
    },
    markStarted: async () => {
      const paymentsRepo = createPaymentsRepository(
        input.env,
        createTenantScope({
          organizationId: input.transfer.organization_id,
          projectId: input.transfer.project_id,
        })
      );
      const startedRow = await paymentsRepo.markTransferSubmissionStarted({
        transferId: input.transfer.id,
        organizationId: input.transfer.organization_id,
        projectId: input.transfer.project_id,
        startedAt: new Date().toISOString(),
      });
      if (startedRow === null) {
        throw conflict("Recurring payment collection transfer changed concurrently");
      }
      row = startedRow;
      submissionStarted = true;
    },
    hasStarted: async () => {
      const paymentsRepo = createPaymentsRepository(
        input.env,
        createTenantScope({
          organizationId: input.transfer.organization_id,
          projectId: input.transfer.project_id,
        })
      );
      const current = await paymentsRepo.getTransferById({
        transferId: input.transfer.id,
        organizationId: input.transfer.organization_id,
        projectId: input.transfer.project_id,
      });
      if (current !== null) row = current;
      submissionStarted = current?.submission_started_at !== null && current !== null;
      return submissionStarted;
    },
    // A definite refusal marks the attempt and its transfer failed in the caller.
    clearSigned: async () => {},
    submittedRow: async () => (submissionStarted ? row : null),
  };
}

async function resolveDestinationTokenAccount(input: {
  destinationAddress: string;
  token: string;
}): Promise<Address> {
  const destinationOwner = assertValidAddress(input.destinationAddress, "destinationAddress");
  const mint = assertValidAddress(input.token, "token");
  const { tokenProgram } = await loadPaymentMintFacts(mint);
  const [receiverAta] = await findAssociatedTokenPda({
    owner: destinationOwner,
    tokenProgram,
    mint,
  });
  return receiverAta;
}

/**
 * Rebuilds a subscriptions-program instruction from the RPC's jsonParsed form so the SDK parser
 * can name its accounts. jsonParsed carries account addresses but not signer/writable roles, so
 * every account is given the read-only role; verification compares addresses and data only.
 *
 * @param parsed - One instruction from the confirmed transaction as returned by the RPC wrapper.
 * @returns The Kit instruction, or null when the instruction is not a subscriptions-program call
 *   with raw data.
 */
function subscriptionsInstructionFromRpc(parsed: ParsedInstruction): Instruction | null {
  if (
    parsed.programId !== subscriptionsProgram.SUBSCRIPTIONS_PROGRAM_ADDRESS ||
    typeof parsed.data !== "string"
  ) {
    return null;
  }
  return {
    programAddress: subscriptionsProgram.SUBSCRIPTIONS_PROGRAM_ADDRESS,
    accounts: parsed.accounts.map((account) => ({
      address: address(account),
      role: AccountRole.READONLY,
    })),
    data: getBase58Encoder().encode(parsed.data),
  };
}

/**
 * The subscriptions program's `SubscriptionTransferEvent`: an emit-event self-CPI signed by the
 * event authority, whose data is the 8-byte event tag, discriminator 2, then the event's fields
 * in program order. The SDK ships no event codecs, so this one mirrors the program's struct.
 */
export interface SubscriptionTransferEvent {
  subscription: Address;
  plan: Address;
  delegator: Address;
  mint: Address;
  amount: bigint;
  periodStartTs: bigint;
  periodEndTs: bigint;
  amountPulledInPeriod: bigint;
  receiver: Address;
  receiverTokenAccount: Address;
  puller: Address;
}

export const subscriptionTransferEventCodec: FixedSizeCodec<
  SubscriptionTransferEvent,
  SubscriptionTransferEvent
> = getHiddenPrefixCodec(
  getStructCodec([
    ["subscription", getAddressCodec()],
    ["plan", getAddressCodec()],
    ["delegator", getAddressCodec()],
    ["mint", getAddressCodec()],
    ["amount", getU64Codec()],
    ["periodStartTs", getI64Codec()],
    ["periodEndTs", getI64Codec()],
    ["amountPulledInPeriod", getU64Codec()],
    ["receiver", getAddressCodec()],
    ["receiverTokenAccount", getAddressCodec()],
    ["puller", getAddressCodec()],
  ]),
  [getConstantCodec(Uint8Array.from([228, 69, 165, 46, 81, 203, 154, 29, 2]))]
);

function readSubscriptionTransferEvent(
  instruction: Instruction,
  eventAuthority: Address
): SubscriptionTransferEvent | null {
  if (
    !isInstructionWithAccounts(instruction) ||
    !isInstructionWithData(instruction) ||
    instruction.accounts[0]?.address !== eventAuthority ||
    instruction.data.length !== subscriptionTransferEventCodec.fixedSize
  ) {
    return null;
  }
  try {
    return subscriptionTransferEventCodec.decode(instruction.data);
  } catch {
    // Another event, or another instruction of the same length: its prefix does not match.
    return null;
  }
}

async function matchesRecurringTransferInstruction(input: {
  rpc: SolanaRpc;
  instruction: Instruction;
  amountBaseUnits: bigint;
  sourceAddress: string;
  subscriberTokenAccount: string;
  subscriptionAuthorityAddress: string;
  subscriptionPda: string;
  planPda: string;
  destinationTokenAccount: string;
  token: string;
  tokenProgram: string;
  eventAuthority: string;
}): Promise<boolean> {
  const { instruction } = input;
  if (
    !isInstructionForProgram(instruction, subscriptionsProgram.SUBSCRIPTIONS_PROGRAM_ADDRESS) ||
    !isInstructionWithAccounts(instruction) ||
    !isInstructionWithData(instruction) ||
    instruction.accounts.length < 10 ||
    subscriptionsProgram.identifySubscriptionsInstruction(instruction) !==
      subscriptionsProgram.SubscriptionsInstruction.TransferSubscription
  ) {
    return false;
  }

  try {
    const parsed = subscriptionsProgram.parseTransferSubscriptionInstruction(instruction);
    const transferHookAccounts = await subscriptionsProgram.resolveTransferHookAccounts(input.rpc, {
      amount: input.amountBaseUnits,
      authority: assertValidAddress(input.subscriptionAuthorityAddress, "subscriptionAuthority"),
      destination: assertValidAddress(input.destinationTokenAccount, "destinationTokenAccount"),
      mint: assertValidAddress(input.token, "token"),
      source: assertValidAddress(input.subscriberTokenAccount, "subscriberTokenAccount"),
      tokenProgram: assertValidAddress(input.tokenProgram, "tokenProgram"),
    });
    const trailingAccounts = instruction.accounts.slice(10);
    const hookAccountsMatch =
      trailingAccounts.length === transferHookAccounts.length &&
      transferHookAccounts.every((account, index) => {
        const trailingAccount = trailingAccounts[index];
        return trailingAccount !== undefined && trailingAccount.address === account.address;
      });
    return (
      parsed.data.transferData.amount === input.amountBaseUnits &&
      parsed.data.transferData.delegator === input.sourceAddress &&
      parsed.data.transferData.mint === input.token &&
      parsed.accounts.subscriptionPda.address === input.subscriptionPda &&
      parsed.accounts.planPda.address === input.planPda &&
      parsed.accounts.subscriptionAuthority.address === input.subscriptionAuthorityAddress &&
      parsed.accounts.delegatorAta.address === input.subscriberTokenAccount &&
      parsed.accounts.receiverAta.address === input.destinationTokenAccount &&
      parsed.accounts.caller.address === input.sourceAddress &&
      parsed.accounts.tokenMint.address === input.token &&
      parsed.accounts.tokenProgram.address === input.tokenProgram &&
      parsed.accounts.eventAuthority.address === input.eventAuthority &&
      parsed.accounts.selfProgram.address === subscriptionsProgram.SUBSCRIPTIONS_PROGRAM_ADDRESS &&
      hookAccountsMatch
    );
  } catch {
    return false;
  }
}

async function verifyRecurringPaymentCollection(input: {
  recurringPayment: PaymentRecurringPaymentRow;
  subscription: PaymentSubscriptionRow;
  attempt: PaymentSubscriptionCollectionAttemptRow;
  transfer: PaymentTransferRow;
  signature: Signature;
  dueAt: string;
  destinationTokenAccount: Address;
}): Promise<VerifiedRecurringPaymentCollection> {
  const proofMismatch = (
    reason:
      | "persisted_evidence_mismatch"
      | "missing_verified_addresses"
      | "on_chain_instruction_mismatch",
    message: string
  ): AppError => {
    logEvent("error", {
      event: "sdp_api_recurring_payment_collection_proof_mismatch",
      reason,
      organization_id: input.transfer.organization_id,
      project_id: input.transfer.project_id,
      recurring_payment_id: input.recurringPayment.id,
      subscription_id: input.subscription.id,
      attempt_id: input.attempt.id,
      transfer_id: input.transfer.id,
      signature: input.signature,
    });
    return conflict(message);
  };
  const providerData = input.transfer.provider_data;
  const attemptMetadata = input.attempt.metadata;
  // A direct subscription's attempt never proves a recurring payment's collection.
  const attemptRecurringPaymentId = isRecurringCollectionAttemptMetadata(attemptMetadata)
    ? attemptMetadata.recurringPaymentId
    : null;
  const providerEvidenceMatches =
    providerData.recurringPaymentId === input.recurringPayment.id &&
    providerData.subscriptionId === input.subscription.id &&
    providerData.collectionDueAt === input.dueAt;
  const persistedEvidenceMatches =
    input.attempt.subscription_id === input.subscription.id &&
    input.attempt.transfer_id === input.transfer.id &&
    input.attempt.due_at === input.dueAt &&
    input.attempt.token === input.recurringPayment.token &&
    input.attempt.amount === input.recurringPayment.amount &&
    attemptRecurringPaymentId === input.recurringPayment.id &&
    (input.transfer.custody_wallet_id === null ||
      input.transfer.custody_wallet_id === input.recurringPayment.source_custody_wallet_id) &&
    input.transfer.wallet_id === input.recurringPayment.source_wallet_id &&
    input.transfer.counterparty_id === input.recurringPayment.counterparty_id &&
    input.transfer.source_address === input.recurringPayment.source_address &&
    input.transfer.destination_address === input.recurringPayment.destination_address &&
    input.transfer.token === input.recurringPayment.token &&
    input.transfer.amount === input.recurringPayment.amount &&
    input.transfer.type === "transfer" &&
    input.transfer.direction === "outbound" &&
    providerEvidenceMatches &&
    (input.attempt.signature === null || input.attempt.signature === input.signature) &&
    input.transfer.signature === input.signature;

  if (!persistedEvidenceMatches) {
    throw proofMismatch(
      "persisted_evidence_mismatch",
      "Recurring payment collection evidence does not match the due payment"
    );
  }
  if (
    !input.recurringPayment.plan_pda ||
    !input.recurringPayment.subscription_pda ||
    !input.subscription.subscription_authority_address ||
    !input.subscription.subscriber_token_account
  ) {
    throw proofMismatch(
      "missing_verified_addresses",
      "Recurring payment collection is missing verified addresses"
    );
  }

  const planPda = input.recurringPayment.plan_pda;
  const subscriptionPda = input.recurringPayment.subscription_pda;
  const subscriptionAuthorityAddress = input.subscription.subscription_authority_address;
  const subscriberTokenAccount = input.subscription.subscriber_token_account;

  const rpc = createClusterRpc();
  const mint = assertValidAddress(input.recurringPayment.token, "token");
  const { tokenProgram, toBaseUnits } = await loadPaymentMintFacts(mint);
  const amountBaseUnits = toBaseUnits(input.recurringPayment.amount);
  const confirmedTransaction = await getTransaction(rpc, input.signature);
  if (!confirmedTransaction) {
    throw solanaRpcError(
      "Recurring payment collection is confirmed but not yet indexed; retry shortly"
    );
  }
  if (confirmedTransaction.err !== null) {
    throw transactionFailed("Recurring payment collection failed on-chain");
  }
  const [eventAuthority] = await subscriptionsProgram.findEventAuthorityPda();

  let hasExpectedInstruction = false;
  let periodEndTs: bigint | null = null;
  for (const parsedInstruction of confirmedTransaction.instructions) {
    const instruction = subscriptionsInstructionFromRpc(parsedInstruction);
    if (instruction === null) continue;
    const event = readSubscriptionTransferEvent(instruction, eventAuthority);
    if (event !== null) {
      if (
        periodEndTs === null &&
        event.subscription === subscriptionPda &&
        event.plan === planPda &&
        event.delegator === input.recurringPayment.source_address &&
        event.mint === mint &&
        event.amount === amountBaseUnits &&
        event.receiverTokenAccount === input.destinationTokenAccount
      ) {
        periodEndTs = event.periodEndTs;
      }
      continue;
    }
    if (
      !hasExpectedInstruction &&
      (await matchesRecurringTransferInstruction({
        rpc,
        instruction,
        amountBaseUnits,
        sourceAddress: input.recurringPayment.source_address,
        subscriberTokenAccount,
        subscriptionAuthorityAddress,
        subscriptionPda,
        planPda,
        destinationTokenAccount: input.destinationTokenAccount,
        token: input.recurringPayment.token,
        tokenProgram,
        eventAuthority,
      }))
    ) {
      hasExpectedInstruction = true;
    }
  }
  // The transfer event names the on-chain billing period the collection spent, whose
  // boundaries follow the subscription's own period start rather than the schedule's due dates.
  if (!hasExpectedInstruction || periodEndTs === null) {
    throw proofMismatch(
      "on_chain_instruction_mismatch",
      "Confirmed transaction does not prove the expected recurring payment collection"
    );
  }

  return {
    attemptId: input.attempt.id,
    dueAt: input.dueAt,
    destinationTokenAccount: input.destinationTokenAccount,
    signature: input.signature,
    transferId: input.transfer.id,
    periodEndAt: new Date(Number(periodEndTs) * 1000),
  };
}

/** A collection failure's API error code, or null for an unexpected error. */
function collectionErrorCode(error: Error): ErrorCode | null {
  return error instanceof AppError ? error.code : null;
}

function collectionRetryMetadata(error: Error): { error: string; retryAfterAt: string } {
  return {
    error: recurringPaymentErrorMessage(error),
    retryAfterAt: new Date(
      Date.now() + RECURRING_PAYMENT_COLLECTION_CONFIG.retryAfterMinutes * 60 * 1000
    ).toISOString(),
  };
}

/**
 * Locks a recurring payment's due collection cycle (`FOR UPDATE`) and confirms
 * no attempt already holds it. Collectors create their attempt under this lock
 * before they sign, so a cycle that is still open here cannot be signed by
 * anyone else until the transaction ends.
 */
async function lockOpenCollectionCycle(
  tx: DatabaseExecutor,
  input: {
    organizationId: string;
    projectId: string;
    recurringPayment: RecurringPaymentCollectionCycleRow;
    attemptedAt: string;
  }
): Promise<boolean> {
  const subscriptionId = input.recurringPayment.subscription_id;
  const dueAt = input.recurringPayment.next_collection_due_at;
  const locked = await tx
    .prepare(
      `SELECT id
         FROM payment_recurring_payments
        WHERE id = ?
          AND organization_id = ?
          AND project_id = ?
          AND status = 'active'
          AND source_custody_wallet_id IS NOT DISTINCT FROM ?
          AND source_wallet_id = ?
          AND source_address = ?
          AND subscription_id = ?
          AND next_collection_due_at = ?
          AND sdp_try_parse_timestamp(next_collection_due_at) <= ?::timestamptz
        FOR UPDATE`
    )
    .bind(
      input.recurringPayment.id,
      input.organizationId,
      input.projectId,
      input.recurringPayment.source_custody_wallet_id,
      input.recurringPayment.source_wallet_id,
      input.recurringPayment.source_address,
      subscriptionId,
      dueAt,
      input.attemptedAt
    )
    .first<{ id: string }>();
  if (!locked) return false;

  const activeAttempt = await createPostgresPaymentSubscriptionsRepository(
    tx
  ).getCollectionAttemptByDue({
    organizationId: input.organizationId,
    projectId: input.projectId,
    subscriptionId,
    dueAt,
    statuses: COLLECTION_ATTEMPT_STATUSES_BLOCKING_NEW_CYCLE,
  });
  return activeAttempt === null;
}

interface RecurringPaymentPause {
  reason: RecurringPaymentPauseReason;
  /** Failed attempts at the due period since the schedule last resumed, this one included. */
  failedAttempts: number;
  /**
   * The pausing failure's API error code, or `UNEXPECTED` for an error SDP did not classify, so
   * an alert can tell a payer's or issuer's refusal from an SDP or dependency fault.
   */
  errorCode: ErrorCode | "UNEXPECTED";
  /**
   * Who refused the collection, when that is proven: `payer` for a custody policy refusal or a
   * preflight refusal the token or subscriptions program raised for the payer's balance or
   * delegation, `issuer` for a token program's frozen-account refusal, and `unconfirmed` for
   * everything else, an expired or on-chain failed send included, so an alert on `unconfirmed`
   * misses no SDP or dependency fault.
   */
  failureSource: RecurringPaymentFailureSource;
}

type RecurringPaymentFailureSource = "payer" | "issuer" | "unconfirmed";

/** The token programs a pull moves tokens through. */
const TOKEN_PROGRAMS: ReadonlySet<string> = new Set([
  TOKEN_PROGRAM_ADDRESS,
  TOKEN_2022_PROGRAM_ADDRESS,
]);

/**
 * Whether a program error proves the payer refused the pull: the token program refused a drained
 * source token account or one whose delegation was revoked (the program is no longer its
 * delegate, so the token program sees an owner mismatch), or the subscriptions program refused a
 * delegation the payer let expire. A code alone proves nothing: the System program, a Token-2022
 * transfer hook or any other program can raise the same numbers.
 *
 * @param programAddress - The program that raised the error.
 * @param code - Its custom error code.
 * @returns Whether it is the payer's refusal.
 */
function isPayerRefusal(programAddress: string, code: number): boolean {
  if (TOKEN_PROGRAMS.has(programAddress)) {
    return (
      code === TOKEN_2022_ERROR__INSUFFICIENT_FUNDS || code === TOKEN_2022_ERROR__OWNER_MISMATCH
    );
  }
  return (
    programAddress === subscriptionsProgram.SUBSCRIPTIONS_PROGRAM_ADDRESS &&
    code === subscriptionsProgram.SUBSCRIPTIONS_ERROR__DELEGATION_EXPIRED
  );
}

const PROGRAM_CUSTOM_ERROR_LINE = /^Program (\S+) failed: custom program error: 0x([0-9a-f]+)$/;

/**
 * The program that raised a preflight refusal's custom error, and the code. The runtime logs a
 * failure line for each program the error unwinds through, innermost first, so the first line
 * names the program that raised it, a CPI's callee rather than its caller.
 *
 * @param refusal - The preflight refusal.
 * @returns The raising program and its code, or null when the logs do not show one that
 *   matches the refusal's error.
 */
function preflightProgramError(
  refusal: SolanaError<
    typeof SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE
  >
): { programAddress: string; code: number } | null {
  const programError = unwrapSimulationError(refusal);
  if (!isSolanaError(programError, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM)) return null;
  const failure = (refusal.context.logs ?? [])
    .map((line) => PROGRAM_CUSTOM_ERROR_LINE.exec(line))
    .find((match) => match !== null);
  if (!failure || Number.parseInt(failure[2], 16) !== programError.context.code) return null;
  return { programAddress: failure[1], code: programError.context.code };
}

/**
 * Classifies a pausing failure's source from what it proves (see `RecurringPaymentPause`).
 *
 * @param error - The failure.
 * @returns Its source.
 */
function recurringPaymentFailureSource(error: Error): RecurringPaymentFailureSource {
  if (!(error instanceof AppError)) return "unconfirmed";
  if (error.code === "CUSTODY_POLICY_REFUSED") return "payer";
  if (
    (error.code !== "TRANSACTION_FAILED" && error.code !== "ACCOUNT_FROZEN") ||
    !isSolanaError(
      error.cause,
      SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE
    )
  ) {
    return "unconfirmed";
  }
  const raised = preflightProgramError(error.cause);
  if (raised === null) return "unconfirmed";
  if (error.code === "ACCOUNT_FROZEN") {
    return TOKEN_PROGRAMS.has(raised.programAddress) ? "issuer" : "unconfirmed";
  }
  return isPayerRefusal(raised.programAddress, raised.code) ? "payer" : "unconfirmed";
}

/**
 * Inside a collection failure's transaction, once an attempt has newly become failed, counts it
 * on the schedule and pauses the schedule when retrying cannot help (HOO-2340): at once on a
 * custody policy refusal, which is deterministic, or once the due period has failed
 * `RECURRING_PAYMENT_COLLECTION_CONFIG.maxFailedAttemptsBeforePause` times since it became due or
 * the schedule last resumed. The increment holds the schedule's row lock, so concurrent failures
 * count one by one, and only an `active` schedule counts or pauses: one canceled, being updated
 * or already paused is left alone. The cron selects only active schedules, so a paused one stops
 * retrying until resumed.
 *
 * @param tx - The failure's transaction.
 * @param input.organizationId - Tenant organization.
 * @param input.projectId - Tenant project.
 * @param input.recurringPaymentId - The schedule.
 * @param input.error - The failure.
 * @param input.pausedAt - The failure's time.
 * @returns The pause, or null when the schedule keeps retrying.
 */
async function pauseFailingRecurringPayment(
  tx: DatabaseExecutor,
  input: {
    organizationId: string;
    projectId: string;
    recurringPaymentId: string;
    error: Error;
    pausedAt: string;
  }
): Promise<RecurringPaymentPause | null> {
  const recurringRepo = createPostgresPaymentRecurringPaymentsRepository(tx);
  const failedAttempts = await recurringRepo.incrementFailedCollectionAttempts(input);
  if (failedAttempts === null) return null;
  const policyRefused = collectionErrorCode(input.error) === "CUSTODY_POLICY_REFUSED";
  if (
    !policyRefused &&
    failedAttempts < RECURRING_PAYMENT_COLLECTION_CONFIG.maxFailedAttemptsBeforePause
  ) {
    return null;
  }
  const reason: RecurringPaymentPauseReason = policyRefused
    ? "custody_policy_refused"
    : "failed_attempts";
  const paused = await recurringRepo.pauseRecurringPayment({
    recurringPaymentId: input.recurringPaymentId,
    organizationId: input.organizationId,
    projectId: input.projectId,
    reason,
    updatedAt: input.pausedAt,
  });
  if (paused === null) return null;
  const errorCode = collectionErrorCode(input.error) ?? "UNEXPECTED";
  return {
    reason,
    failedAttempts,
    errorCode,
    failureSource: recurringPaymentFailureSource(input.error),
  };
}

/**
 * Logs a pause once its transaction has committed.
 *
 * @param pause - The pause, or null when none happened.
 * @param context - The ids that locate it.
 */
function logRecurringPaymentPaused(
  pause: RecurringPaymentPause | null,
  context: {
    organizationId: string;
    projectId: string;
    recurringPaymentId: string;
    subscriptionId: string;
    attemptId: string;
    dueAt: string;
  }
): void {
  if (pause === null) return;
  logEvent("warn", {
    event: "sdp_recurring_payment_paused",
    reason: pause.reason,
    failed_attempts: pause.failedAttempts,
    error_code: pause.errorCode,
    failure_source: pause.failureSource,
    organization_id: context.organizationId,
    project_id: context.projectId,
    recurring_payment_id: context.recurringPaymentId,
    subscription_id: context.subscriptionId,
    attempt_id: context.attemptId,
    due_at: context.dueAt,
  });
}

async function hasRecentCollectionFailure(
  subscriptionsRepo: PaymentSubscriptionsRepository,
  input: {
    organizationId: string;
    projectId: string;
    recurringPayment: RecurringPaymentCollectionCycleRow;
    attemptedAt: string;
  }
): Promise<boolean> {
  const retryBefore = new Date(
    new Date(input.attemptedAt).getTime() -
      RECURRING_PAYMENT_COLLECTION_CONFIG.retryAfterMinutes * 60 * 1000
  ).toISOString();
  const recentFailure = await subscriptionsRepo.getCollectionAttemptByDue({
    organizationId: input.organizationId,
    projectId: input.projectId,
    subscriptionId: input.recurringPayment.subscription_id,
    dueAt: input.recurringPayment.next_collection_due_at,
    statuses: FAILED_COLLECTION_ATTEMPT_STATUSES,
    updatedAfterOrUnreadable: retryBefore,
  });
  return recentFailure !== null;
}

/**
 * Claims a due period for a collection: under the lock collectors take before
 * they sign, one transaction writes the attempt (carrying the request's
 * Idempotency-Key, HOO-1918) and the transfer it will submit, linked. Every
 * keyed attempt therefore has a transfer, and a same-key retry is answered
 * from them. Recipient locks order the claim against archival: an archive that
 * commits first pauses the schedule; one after admission leaves the attempt
 * recoverable. Returns null when the cycle moved on or another attempt holds it.
 */
async function claimCollectionUnderRecurringLock(input: {
  env: Env;
  organizationId: string;
  projectId: string;
  sourceWallet: CustodyWallet;
  recurringPayment: RecurringPaymentCollectionCycleRow;
  attemptedAt: string;
  metadata: PaymentSubscriptionCollectionAttemptMetadata;
  enforceCooldown: boolean;
  initiatedByKeyId: string | null;
  idempotencyKey: string | null;
}): Promise<{
  attempt: PaymentSubscriptionCollectionAttemptRow;
  transfer: PaymentTransferRow;
} | null> {
  const { recurringPayment } = input;
  const outcome = await getDb(input.env).transaction(async (tx) => {
    const destinationAvailable = await lockCollectionDestination(tx, input);
    if (!(await lockOpenCollectionCycle(tx, input))) return null;
    if (!destinationAvailable) {
      const paused = await createPostgresPaymentRecurringPaymentsRepository(
        tx
      ).pauseRecurringPayment({
        recurringPaymentId: recurringPayment.id,
        organizationId: input.organizationId,
        projectId: input.projectId,
        reason: "destination_unavailable",
        updatedAt: input.attemptedAt,
      });
      if (!paused) throw conflict("Recurring payment changed before it could be paused");
      return { kind: "destination_unavailable" as const };
    }

    const subscriptionsRepo = createPostgresPaymentSubscriptionsRepository(tx);
    if (input.enforceCooldown && (await hasRecentCollectionFailure(subscriptionsRepo, input))) {
      return null;
    }
    const claimed = await subscriptionsRepo.createCollectionAttempt({
      id: newCollectionAttemptId(),
      organizationId: input.organizationId,
      projectId: input.projectId,
      subscriptionId: recurringPayment.subscription_id,
      transferId: null,
      token: recurringPayment.token,
      amount: recurringPayment.amount,
      dueAt: recurringPayment.next_collection_due_at,
      attemptedAt: input.attemptedAt,
      status: "processing",
      signature: null,
      error: null,
      metadata: input.metadata,
      createdAt: input.attemptedAt,
      updatedAt: input.attemptedAt,
      idempotencyKey: input.idempotencyKey,
    });
    if (!claimed) return null;

    const paymentsRepo = createPostgresPaymentsRepository(tx, createTenantScope(input));
    const transfer = await paymentsRepo.createTransfer({
      id: generatePaymentTransferId(),
      organizationId: input.organizationId,
      projectId: input.projectId,
      custodyWalletId: input.sourceWallet.id,
      walletId: input.sourceWallet.walletId,
      counterpartyId: recurringPayment.counterparty_id,
      sourceAddress: input.sourceWallet.publicKey,
      destinationAddress: recurringPayment.destination_address,
      token: recurringPayment.token,
      amount: recurringPayment.amount,
      memo: null,
      type: "transfer",
      direction: "outbound",
      status: "processing",
      provider: null,
      providerReference: null,
      deliveryMode: null,
      fiatCurrency: null,
      fiatAmount: null,
      providerData: {
        recurringPaymentId: recurringPayment.id,
        subscriptionId: recurringPayment.subscription_id,
        collectionDueAt: recurringPayment.next_collection_due_at,
      },
      serializedTx: null,
      signature: null,
      slot: null,
      initiatedByKeyId: input.initiatedByKeyId,
      custodyProposal: null,
    });
    if (!transfer) {
      throw internalError("Failed to create collection transfer");
    }
    const attempt = await subscriptionsRepo.updateCollectionAttempt({
      attemptId: claimed.id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      transferId: transfer.id,
      status: "processing",
      updatedAt: input.attemptedAt,
    });
    if (!attempt || attempt.transfer_id !== transfer.id) {
      throw internalError("Failed to link collection attempt to transfer");
    }
    return { kind: "claimed" as const, attempt, transfer };
  });
  if (outcome === null) return null;
  if (outcome.kind === "destination_unavailable") {
    logCollectionDestinationPause(input);
    throw recipientUnavailable();
  }
  return { attempt: outcome.attempt, transfer: outcome.transfer };
}

/**
 * Skips a due collection period that money admission refused (HOO-1955): the
 * organization is deleted or suspended, or its production project lost the
 * entitlement. In one transaction, under the lock collectors take before they
 * sign, it records a `skipped` attempt (shown in the collection history with
 * the reason) and moves the due date to the first boundary after `now`. The
 * job stops selecting the row, and nothing is caught up after re-entitlement.
 *
 * Returns false and changes nothing when the cycle moved on or an attempt
 * already holds it; an in-flight collection finishes through recovery.
 */
export async function skipRefusedRecurringCollectionPeriod(input: {
  env: Env;
  organizationId: string;
  projectId: string;
  recurringPayment: RecurringPaymentCollectionCycleRow;
  refusal: MoneyMovementRefusedError;
  now: Date;
}): Promise<boolean> {
  const { recurringPayment } = input;
  const attemptedAt = input.now.toISOString();
  const dueAt = recurringPayment.next_collection_due_at;
  const nextDueAt = firstRecurringPaymentDueAfter(dueAt, recurringPayment.period_hours, input.now);

  return getDb(input.env).transaction(async (tx) => {
    if (!(await lockOpenCollectionCycle(tx, { ...input, attemptedAt }))) return false;

    const subscriptionsRepo = createPostgresPaymentSubscriptionsRepository(tx);
    const skipped = await subscriptionsRepo.createCollectionAttempt({
      id: newCollectionAttemptId(),
      organizationId: input.organizationId,
      projectId: input.projectId,
      subscriptionId: recurringPayment.subscription_id,
      transferId: null,
      token: recurringPayment.token,
      amount: recurringPayment.amount,
      dueAt,
      attemptedAt,
      status: "skipped",
      signature: null,
      error: input.refusal.message,
      metadata: initialCollectionMetadata({
        recurringPaymentId: recurringPayment.id,
        source: "automated",
        initiatedByKeyId: null,
      }),
      createdAt: attemptedAt,
      updatedAt: attemptedAt,
    });
    if (!skipped) {
      throw internalError("Failed to record the skipped recurring payment period");
    }

    const advanced = await createPostgresPaymentRecurringPaymentsRepository(
      tx
    ).updateRecurringPaymentCollection({
      recurringPaymentId: recurringPayment.id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      currentCollectionDueAt: dueAt,
      nextCollectionDueAt: nextDueAt,
      updatedAt: attemptedAt,
    });
    if (!advanced) {
      throw conflict("Recurring payment changed while skipping a refused period");
    }
    const subscription = await subscriptionsRepo.updateSubscription({
      subscriptionId: recurringPayment.subscription_id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      nextCollectionDueAt: nextDueAt,
      expectedNextCollectionDueAt: dueAt,
      expectedStatus: "active",
      updatedAt: attemptedAt,
    });
    if (!subscription) {
      throw conflict("Subscription changed while skipping a refused period");
    }
    return true;
  });
}

/**
 * Journals an automated collection that failed before it claimed a transfer (an unresolved
 * source wallet, a wallet that may not sign): under the lock collectors take before they sign,
 * one transaction writes the failed attempt and, when the failure means retrying cannot help,
 * pauses the schedule. Nothing is written when the cycle moved on, an attempt holds it, or a
 * failure inside the retry window already recorded it.
 *
 * @param input.env - Runtime environment.
 * @param input.organizationId - Tenant organization.
 * @param input.projectId - Tenant project.
 * @param input.recurringPayment - The due schedule.
 * @param input.initiatedByKeyId - The key that started it, or null for the cron.
 * @param input.error - The failure.
 */
export async function journalAutomatedCollectionFailure(input: {
  env: Env;
  organizationId: string;
  projectId: string;
  recurringPayment: RecurringPaymentCollectionCycleRow;
  initiatedByKeyId: string | null;
  error: Error;
}): Promise<void> {
  const attemptedAt = new Date().toISOString();
  const { recurringPayment } = input;
  const journaled = await getDb(input.env).transaction(async (tx) => {
    if (!(await lockOpenCollectionCycle(tx, { ...input, attemptedAt }))) return null;

    const subscriptionsRepo = createPostgresPaymentSubscriptionsRepository(tx);
    if (await hasRecentCollectionFailure(subscriptionsRepo, { ...input, attemptedAt })) {
      return null;
    }

    const attempt = await subscriptionsRepo.createCollectionAttempt({
      id: newCollectionAttemptId(),
      organizationId: input.organizationId,
      projectId: input.projectId,
      subscriptionId: recurringPayment.subscription_id,
      transferId: null,
      token: recurringPayment.token,
      amount: recurringPayment.amount,
      dueAt: recurringPayment.next_collection_due_at,
      attemptedAt,
      status: "failed",
      signature: null,
      error: recurringPaymentErrorMessage(input.error),
      metadata: retryCollectionMetadata({
        metadata: initialCollectionMetadata({
          recurringPaymentId: recurringPayment.id,
          source: "automated",
          initiatedByKeyId: input.initiatedByKeyId,
        }),
        transferId: null,
        ...collectionRetryMetadata(input.error),
      }),
      createdAt: attemptedAt,
      updatedAt: attemptedAt,
    });
    if (!attempt) return null;
    const pause = await pauseFailingRecurringPayment(tx, {
      organizationId: input.organizationId,
      projectId: input.projectId,
      recurringPaymentId: recurringPayment.id,
      error: input.error,
      pausedAt: attemptedAt,
    });
    return { attempt, pause };
  });
  if (journaled !== null) {
    logRecurringPaymentPaused(journaled.pause, {
      organizationId: input.organizationId,
      projectId: input.projectId,
      recurringPaymentId: recurringPayment.id,
      subscriptionId: journaled.attempt.subscription_id,
      attemptId: journaled.attempt.id,
      dueAt: journaled.attempt.due_at,
    });
  }
}

/**
 * Writes a collection failure's outcome onto its attempt: `failed`, or `confirmed` when its
 * transfer turned out to have landed. A recovery can re-fail an attempt that is already failed, so
 * the write locks the row first and returns its status from before the write; only a newly failed
 * attempt counts toward a pause.
 *
 * @returns The attempt's status before this write.
 */
async function settleCollectionAttempt(
  tx: DatabaseExecutor,
  input: {
    organizationId: string;
    projectId: string;
    attemptId: string;
    transferId: string | null;
    status: keyof typeof COLLECTION_ATTEMPT_STATUSES_SETTLING_TO;
    signature: Signature | null;
    error: string | null;
    metadata: PaymentSubscriptionCollectionAttemptMetadata;
    updatedAt: string;
  }
): Promise<PaymentSubscriptionCollectionAttemptStatus> {
  const settled = await tx
    .prepare(
      `WITH prior AS (
         SELECT id, status
           FROM payment_subscription_collection_attempts
          WHERE id = ?
            AND organization_id = ?
            AND project_id = ?
          FOR UPDATE
       )
       UPDATE payment_subscription_collection_attempts AS attempt
          SET transfer_id = CASE WHEN ?::boolean THEN ? ELSE attempt.transfer_id END,
              status = ?,
              signature = CASE WHEN ?::boolean THEN ? ELSE attempt.signature END,
              error = ?,
              metadata = ?::jsonb,
              updated_at = ?
         FROM prior
        WHERE attempt.id = prior.id
          AND prior.status = ANY(?::text[])
        RETURNING prior.status AS prior_status`
    )
    .bind(
      input.attemptId,
      input.organizationId,
      input.projectId,
      input.transferId !== null,
      input.transferId,
      input.status,
      input.signature !== null,
      input.signature,
      input.error,
      JSON.stringify(input.metadata),
      input.updatedAt,
      [...COLLECTION_ATTEMPT_STATUSES_SETTLING_TO[input.status]]
    )
    .first<{ prior_status: PaymentSubscriptionCollectionAttemptStatus }>();
  if (settled === null) {
    throw internalError("Failed to mark collection attempt failed");
  }
  return settled.prior_status;
}

/**
 * The failed-collection write matched no transfer row: the transfer is confirmed (a pull that
 * landed meanwhile), whose signature the attempt then records. With `requireUnsubmitted`, a
 * transfer that gained a saved send since recovery read it is refused for a retry instead
 * (APE SOLA9-816).
 *
 * @param tx - The transaction the failed-collection write ran in.
 * @param input - The failed collection, with the transfer whose write matched no row.
 * @returns The confirmed transfer's signature.
 * @throws AppError `CONFLICT` when the collector saved its send after recovery read the row.
 */
async function confirmedTransferSignatureAfterMissedFail(
  tx: DatabaseExecutor,
  input: Parameters<typeof markRecurringPaymentCollectionFailedAtomically>[0] & {
    transfer: PaymentTransferRow;
  }
): Promise<Signature> {
  const currentTransfer = await tx
    .prepare(
      `SELECT status, signature
           FROM payment_transfers
          WHERE id = ?
            AND organization_id = ?
            AND project_id = ?`
    )
    .bind(input.transfer.id, input.organizationId, input.projectId)
    .first<{ status: string; signature: string | null }>();

  if (
    input.requireUnsubmitted &&
    currentTransfer !== null &&
    currentTransfer.status !== "confirmed" &&
    currentTransfer.signature !== null
  ) {
    // The collector saved its send after recovery read the row: it may land, so
    // the next recovery reads that send instead of failing the cycle under it.
    throw conflict("Recurring payment collection saved a send while recovering it; retry");
  }
  if (currentTransfer === null || currentTransfer.status !== "confirmed") {
    throw internalError("Failed to mark collection transfer failed");
  }

  const currentSignature = currentTransfer.signature ?? input.submittedSignature;
  if (!currentSignature) {
    throw internalError("Confirmed collection transfer is missing signature");
  }
  return validatedStoredCollectionSignature({
    attemptId: input.attempt.id,
    signature: currentSignature,
    transferId: input.transfer.id,
  });
}

/**
 * Atomically settles a failed collection attempt and its linked transfer.
 *
 * Keep these status writes in one database transaction. Splitting them into
 * independent repository calls can strand a processing transfer behind a failed
 * attempt and block the due-period retry path.
 */
async function markRecurringPaymentCollectionFailedAtomically(input: {
  env: Env;
  organizationId: string;
  projectId: string;
  recurringPaymentId: string;
  attempt: PaymentSubscriptionCollectionAttemptRow;
  transfer: PaymentTransferRow | null;
  submittedSignature: Signature | null;
  /**
   * Fail the transfer only while it still holds no signature and no submission
   * start: what recovery read before deciding the run never sent (APE SOLA9-816).
   * A collector that saved its send since then keeps it, and recovery retries.
   */
  requireUnsubmitted: boolean;
  error: Error;
}): Promise<void> {
  const failedAt = new Date().toISOString();
  const message = recurringPaymentErrorMessage(input.error);
  const metadata = retryCollectionMetadata({
    metadata: recurringMetadataOf(input.attempt.metadata),
    transferId: input.transfer?.id ?? null,
    ...collectionRetryMetadata(input.error),
  });

  const pause = await getDb(input.env).transaction(async (tx) => {
    let confirmedTransferSignature: Signature | null = null;

    if (input.transfer) {
      const transferRows = await tx
        .prepare(
          `UPDATE payment_transfers
              SET status = 'failed',
                  signature = CASE WHEN ?::boolean THEN ? ELSE signature END,
                  error = ?,
                  provider_data = CASE WHEN ?::text IS NULL THEN provider_data
                    ELSE provider_data || jsonb_build_object(
                      'executionFailure', jsonb_build_object('code', ?::text)) END,
                  updated_at = ?
            WHERE id = ?
              AND organization_id = ?
              AND project_id = ?
              AND status IN ('pending', 'processing', 'failed')
              AND (NOT ?::boolean OR (signature IS NULL AND submission_started_at IS NULL))`
        )
        .bind(
          input.submittedSignature !== null,
          input.submittedSignature,
          message,
          collectionErrorCode(input.error),
          collectionErrorCode(input.error),
          failedAt,
          input.transfer.id,
          input.organizationId,
          input.projectId,
          input.requireUnsubmitted
        )
        .run();
      if (transferRows === 0) {
        confirmedTransferSignature = await confirmedTransferSignatureAfterMissedFail(tx, {
          ...input,
          transfer: input.transfer,
        });
      }
    }

    const attemptStatus = confirmedTransferSignature ? "confirmed" : "failed";
    const attemptSignature = confirmedTransferSignature ?? input.submittedSignature;
    const attemptError = confirmedTransferSignature ? null : message;
    let attemptMetadata = metadata;
    if (confirmedTransferSignature !== null) {
      if (input.transfer === null) {
        throw internalError("Confirmed collection is missing its transfer");
      }
      attemptMetadata = linkedTransferCollectionMetadata({
        metadata: recurringMetadataOf(input.attempt.metadata),
        transferId: input.transfer.id,
      });
    }

    const priorStatus = await settleCollectionAttempt(tx, {
      organizationId: input.organizationId,
      projectId: input.projectId,
      attemptId: input.attempt.id,
      transferId: input.transfer?.id ?? null,
      status: attemptStatus,
      signature: attemptSignature,
      error: attemptError,
      metadata: attemptMetadata,
      updatedAt: failedAt,
    });
    if (attemptStatus !== "failed" || priorStatus === "failed") return null;
    return pauseFailingRecurringPayment(tx, {
      organizationId: input.organizationId,
      projectId: input.projectId,
      recurringPaymentId: input.recurringPaymentId,
      error: input.error,
      pausedAt: failedAt,
    });
  });
  logRecurringPaymentPaused(pause, {
    organizationId: input.organizationId,
    projectId: input.projectId,
    recurringPaymentId: input.recurringPaymentId,
    subscriptionId: input.attempt.subscription_id,
    attemptId: input.attempt.id,
    dueAt: input.attempt.due_at,
  });
}

async function finalizeRecurringPaymentCollection(input: {
  env: Env;
  organizationId: string;
  projectId: string;
  recurringPayment: PaymentRecurringPaymentRow;
  subscription: PaymentSubscriptionRow;
  attempt: PaymentSubscriptionCollectionAttemptRow;
  transfer: PaymentTransferRow;
  proof: VerifiedRecurringPaymentCollection;
}): Promise<{
  recurringPayment: PaymentRecurringPaymentRow;
  subscription: PaymentSubscriptionRow;
  collectionAttempt: PaymentSubscriptionCollectionAttemptRow;
  transfer: PaymentTransferRow;
}> {
  const finalizedAt = new Date().toISOString();
  const dueAt = input.proof.dueAt;
  // A collection spends the allowance of the on-chain period it landed in, which can be
  // several periods after `dueAt` and need not share the schedule's boundaries. The next
  // collection is due at the first scheduled time at or after that period ends, so it never
  // asks before the allowance resets; it is always at least one period after `dueAt`.
  const nextDueAt = firstRecurringPaymentDueAfter(
    dueAt,
    input.recurringPayment.period_hours,
    new Date(input.proof.periodEndAt.getTime() - 1)
  );
  const currentPeriodStartAt = new Date(
    parseStoredTimestamp(nextDueAt) - input.recurringPayment.period_hours * 60 * 60 * 1000
  ).toISOString();

  return getDb(input.env).transaction(async (tx) => {
    const recurringRepo = createPostgresPaymentRecurringPaymentsRepository(tx);
    const subscriptionsRepo = createPostgresPaymentSubscriptionsRepository(tx);
    const paymentsRepo = createPostgresPaymentsRepository(
      tx,
      createTenantScope({
        organizationId: input.organizationId,
        projectId: input.projectId,
      })
    );

    const expectedTransferStatus = input.transfer.status;
    const updatedTransfer = await paymentsRepo.updateTransfer({
      transferId: input.transfer.id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      expectedStatus: expectedTransferStatus,
      status: isSuccessfulPaymentTransferStatus(expectedTransferStatus)
        ? expectedTransferStatus
        : "confirmed",
      signature: input.proof.signature,
      error: null,
      updatedAt: finalizedAt,
    });
    if (updatedTransfer === null) {
      throw conflict("Recurring payment transfer changed concurrently");
    }
    const finalizedTransfer = updatedTransfer;
    const updatedAttempt = await subscriptionsRepo.updateCollectionAttempt({
      attemptId: input.attempt.id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      transferId: input.transfer.id,
      status: "confirmed",
      signature: input.proof.signature,
      error: null,
      metadata: linkedTransferCollectionMetadata({
        metadata: recurringMetadataOf(input.attempt.metadata),
        transferId: input.transfer.id,
      }),
      updatedAt: finalizedAt,
    });
    if (updatedAttempt === null) {
      throw conflict("Recurring payment collection attempt changed concurrently");
    }
    const finalizedAttempt = updatedAttempt;
    let finalizedSubscription = input.subscription;
    let finalizedRecurringPayment = input.recurringPayment;
    if (isCollectableRecurringPaymentStatus(input.recurringPayment.status)) {
      const updatedSubscription = await subscriptionsRepo.updateSubscription({
        subscriptionId: input.subscription.id,
        organizationId: input.organizationId,
        projectId: input.projectId,
        currentPeriodStartAt,
        nextCollectionDueAt: nextDueAt,
        expectedNextCollectionDueAt: dueAt,
        expectedStatus: "active",
        updatedAt: finalizedAt,
      });
      if (updatedSubscription === null) {
        throw conflict("Recurring payment subscription changed concurrently");
      }
      finalizedSubscription = updatedSubscription;
      const updatedRecurringPayment = await recurringRepo.updateRecurringPaymentCollection({
        recurringPaymentId: input.recurringPayment.id,
        organizationId: input.organizationId,
        projectId: input.projectId,
        currentCollectionDueAt: dueAt,
        nextCollectionDueAt: nextDueAt,
        destinationTokenAccount: input.proof.destinationTokenAccount,
        updatedAt: finalizedAt,
      });
      if (updatedRecurringPayment === null) {
        throw conflict("Recurring payment changed concurrently");
      }
      finalizedRecurringPayment = updatedRecurringPayment;
    }

    if (
      (isCollectableRecurringPaymentStatus(finalizedRecurringPayment.status) &&
        !hasRecurringPaymentAdvancedPastDueAt(
          finalizedRecurringPayment.next_collection_due_at,
          dueAt
        )) ||
      (finalizedSubscription.status === "active" &&
        isCollectableRecurringPaymentStatus(finalizedRecurringPayment.status) &&
        !hasRecurringPaymentAdvancedPastDueAt(
          finalizedSubscription.next_collection_due_at,
          dueAt
        )) ||
      finalizedAttempt.status !== "confirmed" ||
      finalizedAttempt.signature !== input.proof.signature ||
      finalizedAttempt.id !== input.proof.attemptId ||
      finalizedAttempt.transfer_id !== input.proof.transferId ||
      !isSuccessfulPaymentTransferStatus(finalizedTransfer.status) ||
      finalizedTransfer.signature !== input.proof.signature ||
      finalizedTransfer.id !== input.proof.transferId
    ) {
      throw internalError("Failed to finalize recurring payment collection");
    }

    return {
      recurringPayment: finalizedRecurringPayment,
      subscription: finalizedSubscription,
      collectionAttempt: finalizedAttempt,
      transfer: finalizedTransfer,
    };
  });
}

async function journalRecurringPaymentCollectionError(input: {
  env: Env;
  subscriptionsRepo: PaymentSubscriptionsRepository;
  paymentsRepo: ReturnType<typeof createPaymentsRepository>;
  organizationId: string;
  projectId: string;
  recurringPaymentId: string;
  attempt: PaymentSubscriptionCollectionAttemptRow;
  transfer: PaymentTransferRow | null;
  submittedSignature: Signature | null;
  error: Error;
}): Promise<void> {
  if (input.submittedSignature && !isDefiniteSubmissionError(input.error)) {
    const updatedAt = new Date().toISOString();
    await getDb(input.env).transaction(async (tx) => {
      const subscriptionsRepo = createPostgresPaymentSubscriptionsRepository(tx);
      const paymentsRepo = createPostgresPaymentsRepository(
        tx,
        createTenantScope({
          organizationId: input.organizationId,
          projectId: input.projectId,
        })
      );
      const updatedAttempt = await subscriptionsRepo.updateCollectionAttempt({
        attemptId: input.attempt.id,
        organizationId: input.organizationId,
        projectId: input.projectId,
        ...(input.transfer ? { transferId: input.transfer.id } : {}),
        signature: input.submittedSignature,
        updatedAt,
      });
      if (updatedAttempt?.signature !== input.submittedSignature) {
        throw conflict("Recurring payment collection attempt changed concurrently");
      }
      if (input.transfer) {
        const updatedTransfer = await paymentsRepo.updateTransfer({
          transferId: input.transfer.id,
          organizationId: input.organizationId,
          projectId: input.projectId,
          signature: input.submittedSignature,
          updatedAt,
        });
        if (updatedTransfer?.signature !== input.submittedSignature) {
          throw conflict("Recurring payment collection transfer changed concurrently");
        }
      }
    });
    return;
  }

  await markRecurringPaymentCollectionFailedAtomically({ ...input, requireUnsubmitted: false });
}

async function safeJournalRecurringPaymentCollectionError(input: {
  env: Env;
  subscriptionsRepo: PaymentSubscriptionsRepository;
  paymentsRepo: ReturnType<typeof createPaymentsRepository>;
  organizationId: string;
  projectId: string;
  recurringPaymentId: string;
  attempt: PaymentSubscriptionCollectionAttemptRow;
  transfer: PaymentTransferRow | null;
  submittedSignature: Signature | null;
  error: Error;
}): Promise<void> {
  try {
    await journalRecurringPaymentCollectionError(input);
  } catch (journalError) {
    if (!(journalError instanceof Error)) throw journalError;
    getLogger().error(
      {
        attempt_id: input.attempt.id,
        error: recurringPaymentErrorMessage(journalError),
        has_submitted_signature: input.submittedSignature !== null,
        original_error: recurringPaymentErrorMessage(input.error),
        recurring_payment_id: input.recurringPaymentId,
        transfer_id: input.transfer?.id ?? null,
      },
      "Failed to journal recurring payment collection after failure"
    );
  }
}

async function handleRecurringPaymentCollectionError(input: {
  env: Env;
  subscriptionsRepo: PaymentSubscriptionsRepository;
  paymentsRepo: ReturnType<typeof createPaymentsRepository>;
  organizationId: string;
  projectId: string;
  recurringPayment: PaymentRecurringPaymentRow;
  attempt: PaymentSubscriptionCollectionAttemptRow | null;
  transfer: PaymentTransferRow | null;
  submissionStore: TransferSignedSubmissionStore | null;
  submittedSignature: Signature | null;
  error: Error;
}): Promise<RecurringPaymentCollectionResult> {
  if (!input.attempt) {
    throw input.error;
  }

  const submitted = await input.submissionStore?.submittedRow();
  if (submitted?.signature && !isDefiniteSubmissionError(input.error)) {
    const submittedSignature = validatedStoredCollectionSignature({
      attemptId: input.attempt.id,
      signature: submitted.signature,
      transferId: submitted.id,
    });
    await safeJournalRecurringPaymentCollectionError({
      env: input.env,
      subscriptionsRepo: input.subscriptionsRepo,
      paymentsRepo: input.paymentsRepo,
      organizationId: input.organizationId,
      projectId: input.projectId,
      recurringPaymentId: input.recurringPayment.id,
      attempt: input.attempt,
      transfer: submitted,
      submittedSignature,
      error: input.error,
    });
    if (input.error instanceof AppError && input.error.code === "CONFLICT") {
      throw input.error;
    }
    logEvent("warn", {
      event: "sdp_api_payment_submission_unresolved",
      flow: "recurring",
      reason: "submission_unconfirmed",
      organization_id: input.organizationId,
      project_id: input.projectId,
      recurring_payment_id: input.recurringPayment.id,
      attempt_id: input.attempt.id,
      transfer_id: submitted.id,
      transfer_type: submitted.type,
      signature: submittedSignature,
      error: recurringPaymentErrorMessage(input.error),
    });
    return {
      recurringPayment: input.recurringPayment,
      collectionAttempt: { ...input.attempt, signature: submittedSignature },
      transfer: submitted,
    };
  }

  await safeJournalRecurringPaymentCollectionError({
    env: input.env,
    subscriptionsRepo: input.subscriptionsRepo,
    paymentsRepo: input.paymentsRepo,
    organizationId: input.organizationId,
    projectId: input.projectId,
    recurringPaymentId: input.recurringPayment.id,
    attempt: input.attempt,
    transfer: input.transfer,
    submittedSignature: input.submittedSignature,
    error: input.error,
  });
  throw input.error;
}

async function recoverRecurringPaymentCollection(input: {
  env: Env;
  recurringRepo: PaymentRecurringPaymentsRepository;
  subscriptionsRepo: PaymentSubscriptionsRepository;
  paymentsRepo: ReturnType<typeof createPaymentsRepository>;
  organizationId: string;
  projectId: string;
  recurringPayment: PaymentRecurringPaymentRow;
  subscription: PaymentSubscriptionRow;
  dueAt: string;
  /** A keyed collect request adopting the attempt records its key on it (HOO-1918). */
  idempotencyKey?: string | null;
}): Promise<{
  recurringPayment: PaymentRecurringPaymentRow;
  subscription: PaymentSubscriptionRow;
  collectionAttempt: PaymentSubscriptionCollectionAttemptRow;
  transfer: PaymentTransferRow;
} | null> {
  const existing = await input.subscriptionsRepo.getCollectionAttemptByDue({
    organizationId: input.organizationId,
    projectId: input.projectId,
    subscriptionId: input.subscription.id,
    dueAt: input.dueAt,
    statuses: COLLECTION_ATTEMPT_STATUSES_WITH_SUBMITTED_TRANSFER,
  });
  if (!existing) {
    return null;
  }
  if (!existing.transfer_id) {
    if (!isStaleCollectionAttempt(existing)) {
      throw conflict("Recurring payment collection is already processing");
    }
    await markRecurringPaymentCollectionFailedAtomically({
      env: input.env,
      organizationId: input.organizationId,
      projectId: input.projectId,
      recurringPaymentId: input.recurringPayment.id,
      attempt: existing,
      transfer: null,
      submittedSignature: null,
      requireUnsubmitted: false,
      error: new Error("Recurring payment collection was interrupted before transfer creation"),
    });
    return null;
  }

  const transfer = await input.paymentsRepo.getTransferById({
    transferId: existing.transfer_id,
    organizationId: input.organizationId,
    projectId: input.projectId,
  });
  if (!transfer) {
    throw internalError("Recurring payment collection transfer not found");
  }
  const recoveredSignature = recoverableCollectionSignature({ attempt: existing, transfer });
  if (recoveredSignature === null) {
    if (!isStaleCollectionAttempt(existing)) {
      throw conflict("Recurring payment collection is already processing");
    }
    await markRecurringPaymentCollectionFailedAtomically({
      env: input.env,
      organizationId: input.organizationId,
      projectId: input.projectId,
      recurringPaymentId: input.recurringPayment.id,
      attempt: existing,
      transfer,
      submittedSignature: null,
      requireUnsubmitted: true,
      error: new Error("Recurring payment collection was interrupted before submission"),
    });
    return null;
  }
  if (
    transfer.status === "failed" &&
    transfer.signed_transaction !== null &&
    transfer.last_valid_block_height !== null &&
    transfer.submission_started_at === null
  ) {
    if (!isStaleCollectionAttempt(existing)) {
      throw conflict("Recurring payment collection is already processing");
    }
    await markRecurringPaymentCollectionFailedAtomically({
      env: input.env,
      organizationId: input.organizationId,
      projectId: input.projectId,
      recurringPaymentId: input.recurringPayment.id,
      attempt: existing,
      transfer,
      submittedSignature: recoveredSignature,
      requireUnsubmitted: false,
      error: new Error("Recurring payment collection was interrupted before broadcast"),
    });
    return null;
  }
  const recoveredAttempt = existing;
  const recoveredTransfer = transfer;
  if (input.idempotencyKey) {
    // This request now answers for the period: a retry of it finds the attempt
    // instead of collecting the next one once the due date moves on. An attempt
    // another key already answers for is that request's (a null-key cron
    // attempt is adopted): recovering it here would leave this key free to pull
    // the next period, so it is refused as in flight, unstored.
    const adopted = await input.subscriptionsRepo.adoptCollectionAttemptIdempotencyKey({
      attemptId: existing.id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      idempotencyKey: input.idempotencyKey,
    });
    if (!adopted) {
      throw conflict("Recurring payment collection is already processing");
    }
  }

  const failPull = async (message: string) => {
    await markRecurringPaymentCollectionFailedAtomically({
      env: input.env,
      organizationId: input.organizationId,
      projectId: input.projectId,
      recurringPaymentId: input.recurringPayment.id,
      attempt: existing,
      transfer,
      submittedSignature: recoveredSignature,
      requireUnsubmitted: false,
      error: transactionFailed(message),
    });
    return null;
  };
  const pullOutcome = await readSavedSend(createClusterRpc(), {
    signature: recoveredSignature,
    lastValidBlockHeight:
      transfer.last_valid_block_height === null ? null : BigInt(transfer.last_valid_block_height),
  });
  switch (pullOutcome) {
    case "succeeded":
      break;
    case "pending":
      throw conflict("Recurring payment collection is already processing");
    case "failed":
      return failPull("Recurring payment collection failed on-chain");
    case "expired":
      return failPull("Recurring payment collection expired without landing on-chain");
    default: {
      const exhaustive: never = pullOutcome;
      throw internalError(`Unknown collection pull outcome: ${exhaustive}`);
    }
  }

  try {
    const currentRecurringPayment =
      (await input.recurringRepo.getRecurringPaymentById({
        recurringPaymentId: input.recurringPayment.id,
        organizationId: input.organizationId,
        projectId: input.projectId,
      })) ?? input.recurringPayment;
    const currentSubscription =
      (await input.subscriptionsRepo.getSubscriptionById({
        subscriptionId: input.subscription.id,
        organizationId: input.organizationId,
        projectId: input.projectId,
      })) ?? input.subscription;
    const destinationTokenAccount = currentRecurringPayment.destination_token_account
      ? assertValidAddress(
          currentRecurringPayment.destination_token_account,
          "destinationTokenAccount"
        )
      : await resolveDestinationTokenAccount({
          destinationAddress: currentRecurringPayment.destination_address,
          token: currentRecurringPayment.token,
        });
    const proof = await verifyRecurringPaymentCollection({
      recurringPayment: currentRecurringPayment,
      subscription: currentSubscription,
      attempt: recoveredAttempt,
      transfer: recoveredTransfer,
      signature: recoveredSignature,
      dueAt: input.dueAt,
      destinationTokenAccount,
    });

    return finalizeRecurringPaymentCollection({
      env: input.env,
      organizationId: input.organizationId,
      projectId: input.projectId,
      recurringPayment: currentRecurringPayment,
      subscription: currentSubscription,
      attempt: recoveredAttempt,
      transfer: recoveredTransfer,
      proof,
    });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (error instanceof AppError && error.code === "TRANSACTION_FAILED") {
      await markRecurringPaymentCollectionFailedAtomically({
        env: input.env,
        organizationId: input.organizationId,
        projectId: input.projectId,
        recurringPaymentId: input.recurringPayment.id,
        attempt: existing,
        transfer,
        submittedSignature: recoveredSignature,
        requireUnsubmitted: false,
        error,
      });
      return null;
    }
    await safeJournalRecurringPaymentCollectionError({
      env: input.env,
      subscriptionsRepo: input.subscriptionsRepo,
      paymentsRepo: input.paymentsRepo,
      organizationId: input.organizationId,
      projectId: input.projectId,
      recurringPaymentId: input.recurringPayment.id,
      attempt: existing,
      transfer,
      submittedSignature: recoveredSignature,
      error,
    });
    throw error;
  }
}

export async function recoverOrBlockLifecycleCollection(input: {
  env: Env;
  recurringRepo: PaymentRecurringPaymentsRepository;
  subscriptionsRepo: PaymentSubscriptionsRepository;
  paymentsRepo: ReturnType<typeof createPaymentsRepository>;
  organizationId: string;
  projectId: string;
  recurringPayment: PaymentRecurringPaymentRow;
}): Promise<{
  recurringPayment: PaymentRecurringPaymentRow;
  subscription: PaymentSubscriptionRow | null;
}> {
  if (!input.recurringPayment.subscription_id || !input.recurringPayment.next_collection_due_at) {
    return { recurringPayment: input.recurringPayment, subscription: null };
  }

  const subscription = await input.subscriptionsRepo.getSubscriptionById({
    subscriptionId: input.recurringPayment.subscription_id,
    organizationId: input.organizationId,
    projectId: input.projectId,
  });
  if (!subscription) {
    return { recurringPayment: input.recurringPayment, subscription: null };
  }

  const recovered = await recoverRecurringPaymentCollection({
    env: input.env,
    recurringRepo: input.recurringRepo,
    subscriptionsRepo: input.subscriptionsRepo,
    paymentsRepo: input.paymentsRepo,
    organizationId: input.organizationId,
    projectId: input.projectId,
    recurringPayment: input.recurringPayment,
    subscription,
    dueAt: input.recurringPayment.next_collection_due_at,
  });

  if (recovered) {
    return {
      recurringPayment: recovered.recurringPayment,
      subscription: recovered.subscription,
    };
  }

  return { recurringPayment: input.recurringPayment, subscription };
}

/**
 * Refuses to collect for a canceled schedule, a tombstone (HOO-2339): only a collection signed
 * before its cancel settles, and that runs before this. The subscription, read fresh, shows a
 * cancel that the cron's earlier read of the schedule missed. The cron counts this 409 as skipped,
 * so it journals no failure and counts nothing toward a pause.
 *
 * @param recurringPayment - The schedule as the caller read it.
 * @param subscription - Its subscription, read for this collection.
 * @throws AppError `CONFLICT` when either shows the cancel.
 */
function refuseCanceledCollection(
  recurringPayment: PaymentRecurringPaymentRow,
  subscription: PaymentSubscriptionRow
): void {
  if (
    isCanceledRecurringPaymentStatus(recurringPayment.status) ||
    subscription.status === "canceled"
  ) {
    throw conflict("Recurring payment is canceled");
  }
}

/**
 * Locks the parent before its account, matching parent archival's write order.
 * The claim holds both shared locks until its attempt and transfer commit, so
 * neither archival nor an address edit can slip between active-recipient
 * admission and the claim.
 */
async function lockCollectionDestination(
  tx: DatabaseExecutor,
  input: {
    organizationId: string;
    projectId: string;
    recurringPayment: RecurringPaymentCollectionCycleRow;
  }
): Promise<boolean> {
  const counterparty = await tx
    .prepare(
      `SELECT id FROM counterparties
        WHERE id = ? AND organization_id = ? AND project_id = ? AND status = 'active'
        FOR SHARE`
    )
    .bind(input.recurringPayment.counterparty_id, input.organizationId, input.projectId)
    .first<{ id: string }>();
  if (!counterparty) return false;
  const account = await tx
    .prepare(
      `SELECT id, details->>'address' AS address FROM counterparty_accounts
        WHERE id = ? AND counterparty_id = ? AND organization_id = ? AND project_id = ?
          AND status = 'active'
        FOR SHARE`
    )
    .bind(
      input.recurringPayment.counterparty_account_id,
      input.recurringPayment.counterparty_id,
      input.organizationId,
      input.projectId
    )
    .first<{ id: string; address: string | null }>();
  // The schedule pays the address its plan recorded. An account edited to a
  // different address no longer names that recipient, so the schedule pauses
  // rather than paying an address the account has stopped using.
  return account !== null && account.address === input.recurringPayment.destination_address;
}

function logCollectionDestinationPause(input: {
  organizationId: string;
  projectId: string;
  recurringPayment: PaymentRecurringPaymentRow;
}): void {
  logEvent("warn", {
    event: "sdp_recurring_payment_paused",
    reason: "destination_unavailable",
    organization_id: input.organizationId,
    project_id: input.projectId,
    recurring_payment_id: input.recurringPayment.id,
  });
}

/** Re-check the recipient for a new cycle, after recovery and before signing. */
async function admitCollectionDestination(input: {
  env: Env;
  organizationId: string;
  projectId: string;
  recurringPayment: CollectibleRecurringPaymentRow;
}): Promise<void> {
  try {
    const resolved = await resolveSolanaCounterpartyAccount({
      use: RECURRING_PAYMENT_ACCOUNT_USE,
      env: input.env,
      organizationId: input.organizationId,
      projectId: input.projectId,
      counterpartyId: input.recurringPayment.counterparty_id,
      counterpartyAccountId: input.recurringPayment.counterparty_account_id,
    });
    // An account whose address changed since the schedule recorded it is unavailable to
    // this schedule: its plan pays only the address it recorded.
    if (resolved.destinationAddress === input.recurringPayment.destination_address) return;
  } catch (error) {
    // Active-only, tenant-scoped lookups also refuse missing or moved rows.
    // Database failures must propagate without changing the mandate.
    if (!(error instanceof AppError) || error.code !== "NOT_FOUND") throw error;
  }

  const attemptedAt = new Date().toISOString();
  const paused = await getDb(input.env).transaction(async (tx) => {
    // Another collector may have claimed this cycle since recovery read it.
    // Leave its status intact so that collection keeps its recovery path.
    if (!(await lockOpenCollectionCycle(tx, { ...input, attemptedAt }))) return null;
    return createPostgresPaymentRecurringPaymentsRepository(tx).pauseRecurringPayment({
      recurringPaymentId: input.recurringPayment.id,
      organizationId: input.organizationId,
      projectId: input.projectId,
      reason: "destination_unavailable",
      updatedAt: attemptedAt,
    });
  });
  if (paused) {
    logCollectionDestinationPause(input);
  }
  throw recipientUnavailable();
}

export async function collectRecurringPayment(input: {
  env: Env;
  organizationId: string;
  projectId: string;
  sourceWallet: CustodyWallet;
  recurringPayment: PaymentRecurringPaymentRow;
  initiatedByKeyId: string | null;
  collectionSource: RecurringCollectionSource;
  /**
   * Money admission (HOO-1955), run once, after recovery and right before the
   * attempt that leads to a new signature. A refusal throws
   * `MoneyMovementRefusedError` with nothing written; finishing an in-flight
   * collection never asks.
   */
  admitStart: () => Promise<void>;
  /** The manual request's Idempotency-Key, written on the attempt it claims; null for the cron. */
  idempotencyKey: string | null;
}): Promise<RecurringPaymentCollectionResult> {
  assertRecurringPaymentSourceWallet(input.recurringPayment, input.sourceWallet);
  if (!hasRecoverableRecurringPaymentCollection(input.recurringPayment.status)) {
    throw notCollectable(input.recurringPayment);
  }
  if (!input.recurringPayment.subscription_id || !input.recurringPayment.next_collection_due_at) {
    throw conflict("Recurring payment is missing subscription records");
  }
  const subscriptionsRepo = createPaymentSubscriptionsRepository(
    input.env,
    createTenantScope(input)
  );
  const paymentsRepo = createPaymentsRepository(input.env, createTenantScope(input));
  const recurringRepo = createPaymentRecurringPaymentsRepository(
    input.env,
    createTenantScope(input)
  );
  const subscription = await subscriptionsRepo.getSubscriptionById({
    subscriptionId: input.recurringPayment.subscription_id,
    organizationId: input.organizationId,
    projectId: input.projectId,
  });
  if (!subscription) {
    throw notFound("Subscription");
  }

  const dueAt = input.recurringPayment.next_collection_due_at;
  const recovered = await recoverRecurringPaymentCollection({
    env: input.env,
    recurringRepo,
    subscriptionsRepo,
    paymentsRepo,
    organizationId: input.organizationId,
    projectId: input.projectId,
    recurringPayment: input.recurringPayment,
    subscription,
    dueAt,
    idempotencyKey: input.idempotencyKey,
  });
  if (recovered) return recovered;
  refuseCanceledCollection(input.recurringPayment, subscription);
  if (!isCollectableRecurringPaymentStatus(input.recurringPayment.status)) {
    throw notCollectable(input.recurringPayment);
  }
  assertCollectibleRecurringPayment(input.recurringPayment);
  const recurringPayment = input.recurringPayment;
  if (!recurringPayment.plan_id) {
    throw conflict("Recurring payment is missing subscription records");
  }
  if (!recurringPayment.plan_pda || !recurringPayment.subscription_pda) {
    throw conflict("Recurring payment is missing on-chain subscription records");
  }
  await admitCollectionDestination({ ...input, recurringPayment });
  await input.admitStart();
  const nowIso = new Date().toISOString();

  let attempt: PaymentSubscriptionCollectionAttemptRow | null = null;
  let transfer: PaymentTransferRow | null = null;
  let submittedSignature: Signature | null = null;
  let submissionStore: TransferSignedSubmissionStore | null = null;
  try {
    try {
      await new CustodyRuntimeTargets(getDb(input.env), input.env).admitRuntimeExecution({
        organizationId: input.organizationId,
        projectId: input.projectId,
        custodyWalletId: input.sourceWallet.id,
      });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      if (input.collectionSource === "automated") {
        await journalAutomatedCollectionFailure({
          env: input.env,
          organizationId: input.organizationId,
          projectId: input.projectId,
          recurringPayment: input.recurringPayment,
          initiatedByKeyId: input.initiatedByKeyId,
          error,
        });
      }
      throw error;
    }

    const dueTime = parseStoredTimestamp(dueAt);
    if (!Number.isFinite(dueTime)) {
      throw internalError("Recurring payment has an invalid collection deadline");
    }
    if (dueTime > Date.parse(nowIso)) {
      throw badRequest("Recurring payment collection is not due yet");
    }

    const plan = await subscriptionsRepo.getPlanById({
      planId: recurringPayment.plan_id,
      organizationId: input.organizationId,
      projectId: input.projectId,
    });
    if (!plan) {
      throw notFound("Subscription plan");
    }
    if (plan.status !== "active") {
      throw badRequest("Subscription plan must be active before collection");
    }
    if (subscription.status !== "active") {
      throw badRequest("Subscription must be active before collection");
    }

    const linkedCollection = await claimCollectionUnderRecurringLock({
      env: input.env,
      organizationId: input.organizationId,
      projectId: input.projectId,
      sourceWallet: input.sourceWallet,
      recurringPayment,
      attemptedAt: nowIso,
      metadata: initialCollectionMetadata({
        recurringPaymentId: input.recurringPayment.id,
        source: input.collectionSource,
        initiatedByKeyId: input.initiatedByKeyId,
      }),
      enforceCooldown: input.collectionSource === "automated",
      initiatedByKeyId: input.initiatedByKeyId,
      idempotencyKey: input.idempotencyKey,
    });
    if (!linkedCollection) {
      const recoveredAfterConflict = await recoverRecurringPaymentCollection({
        env: input.env,
        recurringRepo,
        subscriptionsRepo,
        paymentsRepo,
        organizationId: input.organizationId,
        projectId: input.projectId,
        recurringPayment: input.recurringPayment,
        subscription,
        dueAt,
        idempotencyKey: input.idempotencyKey,
      });
      if (recoveredAfterConflict) {
        return recoveredAfterConflict;
      }
      throw conflict("Recurring payment collection is already processing");
    }

    attempt = linkedCollection.attempt;
    transfer = linkedCollection.transfer;
    submissionStore = createRecurringCollectionSignedSubmissionStore({
      env: input.env,
      attempt,
      transfer,
    });

    const rpc = createClusterRpc();
    const sourceOwner = assertValidAddress(input.recurringPayment.source_address, "sourceAddress");
    const destinationOwner = assertValidAddress(
      input.recurringPayment.destination_address,
      "destinationAddress"
    );
    const mint = assertValidAddress(input.recurringPayment.token, "token");
    const custody = new CustodyRuntimeTargets(getDb(input.env), input.env);
    const sourceSigner = await custody.signer<"recurring_payments">(
      {
        organizationId: input.organizationId,
        projectId: input.projectId,
        custodyWalletId: input.sourceWallet.id,
      },
      "recurring.collect"
    );
    if (sourceSigner.address !== input.sourceWallet.publicKey) {
      throw badRequest("Resolved signing wallet does not match source wallet");
    }

    const paymentMint = await loadPaymentMint(mint);
    const { tokenProgram } = paymentMint;
    const sourceTokenAccount = await resolveSourceTokenAccountOrAta(sourceOwner, mint, paymentMint);
    const amountBaseUnits = paymentMint.toBaseUnits(input.recurringPayment.amount);
    if (amountBaseUnits <= 0n) {
      throw badRequest("Subscription amount must be greater than zero");
    }

    const [receiverAta] = await findAssociatedTokenPda({
      owner: destinationOwner,
      tokenProgram,
      mint,
    });
    const planPda = assertValidAddress(recurringPayment.plan_pda, "planPda");
    const subscriptionPda = assertValidAddress(
      recurringPayment.subscription_pda,
      "subscriptionPda"
    );
    const [subscriptionAuthority] = await subscriptionsProgram.findSubscriptionAuthorityPda({
      tokenMint: mint,
      user: sourceOwner,
    });
    const transferHookAccounts = await subscriptionsProgram.resolveTransferHookAccounts(rpc, {
      amount: amountBaseUnits,
      authority: subscriptionAuthority,
      destination: receiverAta,
      mint,
      source: sourceTokenAccount.tokenAccount,
      tokenProgram,
    });
    const feePayment = createSponsorshipFeePayment<"recurring_payments">(
      input.env,
      await resolveProjectSponsorshipScope(input.env, {
        organizationId: input.organizationId,
        projectId: input.projectId,
        actor: { type: "wallet", id: input.sourceWallet.walletId },
      }),
      "recurring.collect",
      { custodyWalletId: input.sourceWallet.id }
    );
    const feePayer = await feePayment.getFeePayer();
    const payer = createNoopSigner(feePayer);
    const createDestinationAtaInstruction = getCreateAssociatedTokenIdempotentInstruction({
      payer,
      ata: receiverAta,
      owner: destinationOwner,
      mint,
      tokenProgram,
    });
    const collectInstruction =
      await subscriptionsProgram.getTransferSubscriptionOverlayInstructionAsync({
        amount: amountBaseUnits,
        caller: sourceSigner,
        delegator: sourceOwner,
        planPda,
        receiverAta,
        subscriptionPda,
        tokenMint: mint,
        tokenProgram,
        transferHookAccounts,
      });

    const recurringPaymentWithDestination =
      await recurringRepo.updateRecurringPaymentDestinationTokenAccount({
        recurringPaymentId: input.recurringPayment.id,
        organizationId: input.organizationId,
        projectId: input.projectId,
        destinationTokenAccount: receiverAta,
        updatedAt: new Date().toISOString(),
      });
    if (!recurringPaymentWithDestination) {
      throw conflict("Recurring payment is no longer active");
    }

    const signature = await sendSubscriptionInstructions({
      movement: "recurring.collect",
      env: input.env,
      organizationId: input.organizationId,
      projectId: input.projectId,
      sourceWallet: input.sourceWallet,
      sourceSigner,
      // The authority may spend exactly this pull (HOO-2339): the pull spends it back to 0.
      instructions: [
        createDestinationAtaInstruction,
        approveSubscriptionAuthority({
          tokenAccount: sourceTokenAccount.tokenAccount,
          authority: subscriptionAuthority,
          owner: sourceSigner,
          amount: amountBaseUnits,
          tokenProgram,
        }),
        collectInstruction,
      ],
      feePayer,
      submissionStore,
    });
    submittedSignature = signature;
    const submittedAt = new Date().toISOString();
    const attemptId = attempt.id;
    const transferId = transfer.id;
    const submitted = await getDb(input.env).transaction(async (tx) => {
      const txSubscriptionsRepo = createPostgresPaymentSubscriptionsRepository(tx);
      const txPaymentsRepo = createPostgresPaymentsRepository(
        tx,
        createTenantScope({ organizationId: input.organizationId, projectId: input.projectId })
      );
      const updatedAttempt = await txSubscriptionsRepo.updateCollectionAttempt({
        attemptId,
        organizationId: input.organizationId,
        projectId: input.projectId,
        signature,
        status: "processing",
        error: null,
        updatedAt: submittedAt,
      });
      if (!updatedAttempt) {
        throw internalError("Failed to update collection attempt");
      }
      const updatedTransfer = await txPaymentsRepo.updateTransfer({
        transferId,
        organizationId: input.organizationId,
        projectId: input.projectId,
        signature,
        error: null,
        updatedAt: submittedAt,
      });
      if (!updatedTransfer) {
        throw internalError("Failed to update collection transfer");
      }
      return { attempt: updatedAttempt, transfer: updatedTransfer };
    });
    attempt = submitted.attempt;
    transfer = submitted.transfer;

    await confirmSubscriptionSignature(signature, "Recurring payment collection failed on-chain");
    const proof = await verifyRecurringPaymentCollection({
      recurringPayment: recurringPaymentWithDestination,
      subscription,
      attempt,
      transfer,
      signature,
      dueAt,
      destinationTokenAccount: receiverAta,
    });

    return finalizeRecurringPaymentCollection({
      env: input.env,
      organizationId: input.organizationId,
      projectId: input.projectId,
      recurringPayment: input.recurringPayment,
      subscription,
      attempt,
      transfer,
      proof,
    });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    getLogger().error(
      {
        err: error,
        organization_id: input.organizationId,
        project_id: input.projectId,
        recurring_payment_id: input.recurringPayment.id,
        attempt_id: attempt?.id ?? null,
        transfer_id: transfer?.id ?? null,
      },
      "Recurring payment collection failed"
    );
    return handleRecurringPaymentCollectionError({
      env: input.env,
      subscriptionsRepo,
      paymentsRepo,
      organizationId: input.organizationId,
      projectId: input.projectId,
      recurringPayment: input.recurringPayment,
      attempt,
      transfer,
      submissionStore,
      submittedSignature,
      error,
    });
  }
}

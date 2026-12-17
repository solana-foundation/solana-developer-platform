import { compareDecimalAmounts } from "@sdp/payments/decimal";
import { SdpRpcError } from "@sdp/rpc/errors";
import { createClusterRpc } from "@sdp/rpc/factory";
import { getSignatureStatuses, getSignaturesForAddress, type SignatureInfo } from "@sdp/rpc/solana";
import { assertValidAddress } from "@sdp/solana/address";
import { AmountError, formatDecimalAmount, parseTokenAmount } from "@sdp/solana/amount";
import {
  type ClosedUnpaidPaymentRequestStatus,
  isClosedUnpaidPaymentRequestStatus,
} from "@sdp/types/payments";
import { isStoredDeadlineReached, parseStoredTimestamp } from "@sdp/types/timestamps";
import { SOL_MINT } from "@sdp/types/well-known-tokens";
import {
  type Address,
  isSolanaError,
  type Signature,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_UNSUPPORTED_TRANSACTION_VERSION,
  signature,
} from "@solana/kit";
import { ValidateTransferError } from "@solana/pay";
import { z } from "zod";
import { isPostgresUniqueViolation } from "@/db/postgres-utils";
import {
  type PaymentRequestCheckOutcome,
  type PaymentRequestRow,
  type PaymentRequestsRepository,
  SETTLEMENT_BLOCKED_REASONS,
  type SettlementBlockedReason,
  type SignatureScanPosition,
} from "@/db/repositories/payment-requests.repository";
import type { PaymentsRepository, PaymentTransferRow } from "@/db/repositories/payments.repository";
import {
  createPaymentRequestsRepository,
  createTransactionalPaymentRequestsRepository,
  createTransactionalPaymentsRepository,
} from "@/db/repositories/repository-factory";
import { AppError, internalError, rateLimited, solanaRpcError } from "@/lib/errors";
import { rethrowRpcUnavailable } from "@/lib/rpc-unavailable";
import { createTenantScope } from "@/lib/tenant-scope";
import { getLogger } from "@/runtime/logger";
import { describeError, logEvent } from "@/runtime/money-path-events";
import { createSystemAuditService, type SystemAuditLogEntry } from "@/services/audit.service";
import {
  type PaymentRequestTransferFields,
  validatePaymentRequestTransfer,
} from "@/services/payments/payment-request-transfer";
import { loadPaymentMint, type PaymentMint } from "@/services/payments/token-amount";
import type { Env } from "@/types/env";

const SIGNATURE_PAGE_SIZE = 1000;
const MAX_SIGNATURE_PAGES = 5;
const VERIFY_BUDGET = 25;
const PAYMENT_SEARCH_RETRY_AFTER_SECONDS = 5;
const RETRYABLE_TRANSFER_CHECK_ERRORS: ReadonlySet<string> = new Set([
  "Transaction not found",
  "Transaction meta missing",
  "Transaction decode failed",
  // The parsed body the amount is read from can lag the raw one the transfer was checked on.
  "Movement not readable",
  // A fee the mint no longer records leaves the payment unproven, not short: the candidate stays
  // unresolved for reconciliation rather than being skipped.
  "Amount not proven",
]);
const UNREADABLE_SIGNATURE_GIVE_UP_MS = 60 * 60 * 1000;

/**
 * How far below the confirmed block height a sponsored transaction's last valid block height
 * may sit and still count as able to land.
 */
const SPONSORED_CLAIM_BLOCK_MARGIN = 150n;

/**
 * The live-claim floor: the lowest last valid block height a sponsored transaction may hold and
 * still land, the confirmed height less a margin. Every hold on a live claim reads it here: the
 * hot lane, the expiry lane and a cancel. A lagging node reads a lower height, so a hold lasts
 * longer, which is the safe direction.
 *
 * @returns The height below which a sponsored transaction can no longer land.
 * @throws AppError `SOLANA_RPC_ERROR` when the cluster answers with a persistent Solana error; an
 *   SDP RPC error or a transient one passes through, for the API's `503 RPC_UNAVAILABLE`.
 */
export async function readLiveClaimFloor(): Promise<bigint> {
  let blockHeight: bigint;
  try {
    blockHeight = await createClusterRpc().getBlockHeight({ commitment: "confirmed" }).send();
  } catch (error) {
    rethrowRpcUnavailable(error);
    if (error instanceof SdpRpcError || !isSolanaError(error)) throw error;
    logEvent("warn", {
      event: "payment_requests.claim_floor_read_failed",
      ...describeError(error),
    });
    throw solanaRpcError("Could not read the cluster's block height; retry");
  }
  return blockHeight - SPONSORED_CLAIM_BLOCK_MARGIN;
}

export function isPaymentRequestExpired(expiresAt: string | null): boolean {
  return isStoredDeadlineReached(expiresAt, Date.now());
}

const foundPaymentSchema = z.object({
  signature: z.custom<Signature>(),
  slot: z.bigint(),
  blockTime: z.bigint().nullable(),
  /** The verified outer instruction: the one that carries the reference. */
  instructionIndex: z.number().int().nonnegative(),
  /**
   * What that instruction paid, as a decimal: the request's amount or more. Null when a fee the
   * mint withheld cannot be known; the recipient's balance proved the payment.
   */
  paidAmount: z.string().nullable(),
  /** The rest of the row the deposit sync records for that instruction. */
  movement: z.object({
    sourceAddress: z.string(),
    slot: z.number().nullable(),
    fee: z.number().nullable(),
    occurredAt: z.string(),
  }),
});
type FoundPayment = z.infer<typeof foundPaymentSchema>;

const paymentSearchResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("paid"), found: foundPaymentSchema }),
  z.object({ kind: z.literal("pending") }),
  z.object({ kind: z.literal("skipped"), reason: z.enum(SETTLEMENT_BLOCKED_REASONS) }),
  z.object({ kind: z.literal("none") }),
]);
type PaymentSearchResult = z.infer<typeof paymentSearchResultSchema>;

const candidateVerdictSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("paid"), found: foundPaymentSchema }),
  z.object({ kind: z.literal("rejected") }),
  z.object({ kind: z.literal("retry"), reason: z.string() }),
]);
type CandidateVerdict = z.infer<typeof candidateVerdictSchema>;

interface StuckSignature {
  signature: string | null;
  since: string | null;
}

const NOT_STUCK: StuckSignature = { signature: null, since: null };

interface SignatureScanOutcome {
  cursor: Signature | null;
  progress: Signature | null;
  scannedAll: boolean;
  found: FoundPayment | null;
  stuck: StuckSignature;
  hadRetry: boolean;
}

function trackUnreadableCandidate(
  row: PaymentRequestRow,
  candidate: SignatureInfo,
  reason: string,
  stuck: StuckSignature
): StuckSignature {
  // Keep the first unresolved candidate as the late-watch sentinel. Newer
  // unreadable signatures remain behind the safe cursor and get another scan.
  if (stuck.signature !== null && stuck.signature !== candidate.signature) {
    return stuck;
  }
  const since =
    stuck.signature === candidate.signature && stuck.since !== null
      ? parseStoredTimestamp(stuck.since)
      : Number.NaN;
  if (Number.isNaN(since)) {
    return { signature: candidate.signature, since: new Date().toISOString() };
  }
  if (Date.now() - since < UNREADABLE_SIGNATURE_GIVE_UP_MS) {
    return stuck;
  }
  if (row.status === "awaiting_payment") {
    logEvent("warn", {
      event: "payment_requests.signature_unreadable",
      payment_request_id: row.id,
      signature: candidate.signature,
      reason,
    });
  }
  return stuck;
}

const transferExpectationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("expected"), fields: z.custom<PaymentRequestTransferFields>() }),
  z.object({ kind: z.literal("blocked"), reason: z.enum(SETTLEMENT_BLOCKED_REASONS) }),
]);
type TransferExpectation = z.infer<typeof transferExpectationSchema>;

interface PaidTransition {
  row: PaymentRequestRow;
  from: "awaiting_payment" | ClosedUnpaidPaymentRequestStatus | null;
}

interface PaymentRequestKey {
  requestId: string;
  organizationId: string;
  projectId: string;
}

export async function reconcilePaymentRequest(
  env: Env,
  row: PaymentRequestRow,
  setRetryAfter: (seconds: number) => void
): Promise<PaymentRequestRow> {
  if (row.status !== "awaiting_payment" || isPaymentRequestExpired(row.expires_at)) {
    return row;
  }
  if (row.custody_wallet_id === null) {
    throw new AppError("CONFLICT", "Payment request wallet identity is unresolved");
  }
  const result = await findValidPayment(env, row);
  if (result.kind === "pending") {
    setRetryAfter(PAYMENT_SEARCH_RETRY_AFTER_SECONDS);
    throw rateLimited("A payment to this request may still be confirming; retry shortly");
  }
  if (result.kind === "none" || result.kind === "skipped") {
    return row;
  }
  return settlePaymentRequest(env, row, row.custody_wallet_id, result.found);
}

/** A background check's outcome: the row after it and how the check ended. */
export interface PaymentRequestCheck {
  row: PaymentRequestRow;
  outcome: Exclude<PaymentRequestCheckOutcome, { kind: "failed" }>;
}

function skippedCheck(row: PaymentRequestRow): PaymentRequestCheck {
  return { row, outcome: { kind: "skipped" } };
}

function readCheck(row: PaymentRequestRow): PaymentRequestCheck {
  return { row, outcome: { kind: "read" } };
}

function blockedCheck(
  row: PaymentRequestRow,
  reason: SettlementBlockedReason
): PaymentRequestCheck {
  return { row, outcome: { kind: "blocked", reason } };
}

async function settleIfPaid(
  env: Env,
  row: PaymentRequestRow,
  custodyWalletId: string,
  result: PaymentSearchResult
): Promise<PaymentRequestCheck> {
  switch (result.kind) {
    case "paid":
      return readCheck(await settlePaymentRequest(env, row, custodyWalletId, result.found));
    case "pending":
    case "none":
      return readCheck(row);
    case "skipped":
      return blockedCheck(row, result.reason);
    default: {
      const unreachable: never = result;
      throw internalError(`Unhandled payment search result ${String(unreachable)}`);
    }
  }
}

export async function checkAwaitingPaymentRequest(
  env: Env,
  row: PaymentRequestRow
): Promise<PaymentRequestCheck> {
  if (
    row.status !== "awaiting_payment" ||
    isPaymentRequestExpired(row.expires_at) ||
    row.custody_wallet_id === null
  ) {
    return skippedCheck(row);
  }
  return settleIfPaid(env, row, row.custody_wallet_id, await findValidPayment(env, row));
}

export async function closeLapsedPaymentRequest(
  env: Env,
  row: PaymentRequestRow
): Promise<PaymentRequestCheck> {
  if (row.status !== "awaiting_payment" || !isPaymentRequestExpired(row.expires_at)) {
    return skippedCheck(row);
  }
  if (row.custody_wallet_id === null) {
    return skippedCheck(await markExpired(env, row, false));
  }
  const result = await findValidPayment(env, row);
  switch (result.kind) {
    case "paid":
    case "pending":
      return settleIfPaid(env, row, row.custody_wallet_id, result);
    case "none":
      return readCheck(await markExpired(env, row, true));
    case "skipped":
      return blockedCheck(await markExpired(env, row, false), result.reason);
    default: {
      const unreachable: never = result;
      throw internalError(`Unhandled payment search result ${String(unreachable)}`);
    }
  }
}

/**
 * The late-payment watch over a request that closed without a payment, expired or canceled: a
 * payer who signed before it closed can still land the transfer, and that money is recorded.
 *
 * @param env - The bindings.
 * @param row - The closed request.
 * @returns The row after the check and how the check ended.
 */
export async function checkClosedPaymentRequestForLatePayment(
  env: Env,
  row: PaymentRequestRow
): Promise<PaymentRequestCheck> {
  if (!isClosedUnpaidPaymentRequestStatus(row.status) || row.custody_wallet_id === null) {
    return skippedCheck(row);
  }
  return settleIfPaid(env, row, row.custody_wallet_id, await findValidPayment(env, row));
}

/**
 * Whether a payment landed after the request closed: past its expiry, or after its cancel.
 * Without a block time, a close already in the past counts as late.
 *
 * @param blockTime - The payment's block time in seconds, when the chain reported one.
 * @param closedAt - When the request closed or closes; null for one that never expires.
 * @returns True when the payment landed after `closedAt`.
 */
function isPaidLate(blockTime: bigint | null, closedAt: string | null): boolean {
  if (closedAt === null) {
    return false;
  }
  return blockTime !== null
    ? Number(blockTime) * 1000 > parseStoredTimestamp(closedAt)
    : isPaymentRequestExpired(closedAt);
}

async function findValidPayment(env: Env, row: PaymentRequestRow): Promise<PaymentSearchResult> {
  const reference = assertValidAddress(row.reference, "reference");
  const expectation = await expectedTransfer(row, reference);
  if (expectation.kind === "blocked") {
    return { kind: "skipped", reason: expectation.reason };
  }
  const expected = expectation.fields;
  const from: SignatureScanPosition = {
    cursor: row.signature_scan_cursor,
    before: row.signature_scan_before,
    progress: row.signature_scan_progress,
    cycleHadRetry: row.signature_scan_cycle_had_retry,
    stuckSignature: row.signature_scan_stuck_signature,
    stuckSince: row.signature_scan_stuck_since,
  };
  const fetched = await fetchUnscannedSignatures(reference, from);
  const resumeBefore = fetched.newestFirst.at(-2);
  if (fetched.truncated && resumeBefore !== undefined) {
    logEvent("warn", {
      event: "payment_requests.signature_scan_truncated",
      requestId: row.id,
      organizationId: row.organization_id,
      projectId: row.project_id,
      fetched: fetched.newestFirst.length,
      resumed: from.before !== null,
    });
    await advanceSignatureScan(env, row, from, { ...from, before: resumeBefore.signature });
    return { kind: "pending" };
  }
  const scan = await evaluateOldestFirst(row, expected, [...fetched.newestFirst].reverse(), from);
  if (scan.found !== null) {
    // Leave the scan position retryable until the transfer and paid transition commit.
    return { kind: "paid", found: scan.found };
  }
  const cycleFinished = scan.scannedAll && from.before === null;
  const cycleHadRetry = from.cycleHadRetry || scan.hadRetry;
  const hasUnresolved = cycleHadRetry || scan.stuck.signature !== null;
  const cleanSegment = scan.scannedAll && !hasUnresolved;
  const latestProgress = scan.progress ?? from.progress;
  const to: SignatureScanPosition = {
    cursor: cleanSegment ? (latestProgress ?? from.cursor) : (scan.cursor ?? from.cursor),
    before: scan.scannedAll ? null : from.before,
    progress: cycleFinished || cleanSegment ? null : latestProgress,
    cycleHadRetry: cycleFinished ? false : cycleHadRetry,
    stuckSignature: cleanSegment ? null : scan.stuck.signature,
    stuckSince: cleanSegment ? null : scan.stuck.since,
  };
  await advanceSignatureScan(env, row, from, to);
  // A complete pass can close an expired request after an hour. The safe cursor
  // stays behind every unreadable candidate, so the late watch can retry them.
  const stuckSince = to.stuckSince === null ? Number.NaN : parseStoredTimestamp(to.stuckSince);
  const agedUnresolved =
    hasUnresolved &&
    !Number.isNaN(stuckSince) &&
    Date.now() - stuckSince >= UNREADABLE_SIGNATURE_GIVE_UP_MS;
  if (cycleFinished && agedUnresolved && isPaymentRequestExpired(row.expires_at)) {
    return { kind: "none" };
  }
  return cycleFinished && !hasUnresolved ? { kind: "none" } : { kind: "pending" };
}

async function fetchUnscannedSignatures(
  reference: Address,
  from: SignatureScanPosition
): Promise<{ newestFirst: SignatureInfo[]; truncated: boolean }> {
  const checkedThrough = from.progress ?? from.cursor;
  const until = checkedThrough === null ? undefined : signature(checkedThrough);
  const newestFirst: SignatureInfo[] = [];
  let before = from.before === null ? undefined : signature(from.before);
  for (let pages = 0; pages < MAX_SIGNATURE_PAGES; pages++) {
    const page = await getSignaturesForAddress(createClusterRpc(), reference, {
      commitment: "confirmed",
      limit: SIGNATURE_PAGE_SIZE,
      until,
      before,
    });
    newestFirst.push(...page);
    const last = page.at(-1);
    if (page.length < SIGNATURE_PAGE_SIZE || last === undefined) {
      return { newestFirst, truncated: false };
    }
    before = last.signature;
  }
  return { newestFirst, truncated: true };
}

async function evaluateOldestFirst(
  row: PaymentRequestRow,
  expected: PaymentRequestTransferFields,
  oldestFirst: readonly SignatureInfo[],
  from: SignatureScanPosition
): Promise<SignatureScanOutcome> {
  let cursor: Signature | null = null;
  let progress: Signature | null = null;
  let verified = 0;
  let stuck: StuckSignature = { signature: from.stuckSignature, since: from.stuckSince };
  let hadRetry = false;
  let contiguous = stuck.signature === null && !from.cycleHadRetry;
  for (const candidate of oldestFirst) {
    let verdict: CandidateVerdict = { kind: "rejected" };
    if (candidate.err === null) {
      if (verified >= VERIFY_BUDGET) {
        return { cursor, progress, scannedAll: false, found: null, stuck, hadRetry };
      }
      verified++;
      verdict = await judgeCandidate(expected, candidate);
    }
    if (verdict.kind === "retry") {
      hadRetry = true;
      contiguous = false;
      stuck = trackUnreadableCandidate(row, candidate, verdict.reason, stuck);
    } else if (candidate.signature === stuck.signature) {
      stuck = NOT_STUCK;
      if (!hadRetry && !from.cycleHadRetry && from.progress === null) contiguous = true;
    }
    switch (verdict.kind) {
      case "paid":
        return {
          cursor,
          progress,
          scannedAll: false,
          found: verdict.found,
          stuck: NOT_STUCK,
          hadRetry,
        };
      case "retry":
        break;
      case "rejected":
        if (contiguous) cursor = candidate.signature;
        break;
      default: {
        const unreachable: never = verdict;
        throw internalError(`Unhandled candidate verdict ${String(unreachable)}`);
      }
    }
    progress = candidate.signature;
  }
  return {
    cursor,
    progress,
    scannedAll: true,
    found: null,
    stuck,
    hadRetry,
  };
}

async function judgeCandidate(
  expected: PaymentRequestTransferFields,
  candidate: SignatureInfo
): Promise<CandidateVerdict> {
  const [status] = await getSignatureStatuses(createClusterRpc(), [candidate.signature], {
    searchTransactionHistory: true,
  });
  if (status === null || status === undefined) {
    return { kind: "retry", reason: "not_confirmed" };
  }
  if (status.err !== null) {
    return { kind: "rejected" };
  }
  if (status.confirmationStatus !== "finalized") {
    return { kind: "retry", reason: "not_finalized" };
  }
  let validated: Awaited<ReturnType<typeof validatePaymentRequestTransfer>>;
  try {
    validated = await validatePaymentRequestTransfer(candidate.signature, expected);
  } catch (err) {
    if (isSolanaError(err, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_UNSUPPORTED_TRANSACTION_VERSION)) {
      return { kind: "retry", reason: "unsupported_transaction_version" };
    }
    if (!(err instanceof ValidateTransferError)) {
      throw err;
    }
    return RETRYABLE_TRANSFER_CHECK_ERRORS.has(err.message)
      ? { kind: "retry", reason: err.message }
      : { kind: "rejected" };
  }
  return {
    kind: "paid",
    found: {
      signature: candidate.signature,
      slot: candidate.slot,
      // The movement's time is the block time the parser read, through getBlockTime when the
      // transaction and signature lists carried none; the late check and audit use it too.
      blockTime:
        validated.blockTime ??
        candidate.blockTime ??
        BigInt(Math.floor(parseStoredTimestamp(validated.movement.occurredAt) / 1000)),
      instructionIndex: validated.instructionIndex,
      paidAmount:
        validated.paidAmount === null
          ? null
          : formatDecimalAmount(validated.paidAmount, expected.decimals),
      movement: validated.movement,
    },
  };
}

async function expectedTransfer(
  row: PaymentRequestRow,
  reference: Address
): Promise<TransferExpectation> {
  let mint: PaymentMint;
  try {
    mint = await loadPaymentMint(assertValidAddress(row.token, "token"));
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== "BAD_REQUEST") throw error;
    getLogger().warn(
      { payment_request_id: row.id, reason: "mint_not_admitted", error: error.message },
      "Payment request settlement skipped"
    );
    return { kind: "blocked", reason: "mint_not_admitted" };
  }
  let amount: bigint;
  try {
    amount = parseTokenAmount(row.amount, mint.decimals);
  } catch (error) {
    // Legacy requests may predate create-time precision checks. They must
    // never settle against a rounded or out-of-range amount.
    if (!(error instanceof AmountError)) throw error;
    getLogger().warn(
      { payment_request_id: row.id, reason: "invalid_amount", error: error.message },
      "Payment request settlement skipped"
    );
    return { kind: "blocked", reason: "invalid_amount" };
  }
  const fields: PaymentRequestTransferFields = {
    recipient: assertValidAddress(row.destination_address, "destinationAddress"),
    amount,
    decimals: mint.decimals,
    tokenProgram: mint.tokenProgram,
    reference,
    ...(row.token === SOL_MINT ? {} : { splToken: assertValidAddress(row.token, "token") }),
  };
  return { kind: "expected", fields };
}

async function advanceSignatureScan(
  env: Env,
  row: PaymentRequestRow,
  from: SignatureScanPosition,
  to: SignatureScanPosition
): Promise<void> {
  if (
    from.cursor === to.cursor &&
    from.before === to.before &&
    from.progress === to.progress &&
    from.cycleHadRetry === to.cycleHadRetry &&
    from.stuckSignature === to.stuckSignature &&
    from.stuckSince === to.stuckSince
  ) {
    return;
  }
  const key = paymentRequestKey(row);
  await createPaymentRequestsRepository(
    env,
    createTenantScope({ organizationId: key.organizationId, projectId: key.projectId })
  ).advanceSignatureScan({ ...key, from, to });
}

async function settlePaymentRequest(
  env: Env,
  row: PaymentRequestRow,
  custodyWalletId: string,
  found: FoundPayment
): Promise<PaymentRequestRow> {
  const key = paymentRequestKey(row);
  const scope = createTenantScope({ organizationId: key.organizationId, projectId: key.projectId });
  const audit = createSystemAuditService(env);
  const settle = () =>
    audit.logSystemWithin(async (db) => {
      const transfer = await recordInboundTransfer(
        createTransactionalPaymentsRepository(db, scope),
        row,
        key.projectId,
        custodyWalletId,
        found
      );
      const transition = await transitionToPaid(
        createTransactionalPaymentRequestsRepository(db, scope),
        row,
        key,
        transfer.id,
        found.blockTime
      );
      return {
        entry: transition.from === null ? null : settlementAuditEntry(transition, transfer, found),
        result: transition.row,
      };
    });
  try {
    return await settle();
  } catch (err) {
    if (!isPostgresUniqueViolation(err)) {
      throw err;
    }
    return settle();
  }
}

/**
 * Move a request to paid by its settling transfer, from whichever state it is in when the
 * payment is found: open, or closed without a payment. A closed one is paid late when the
 * payment landed after it closed: past `expires_at` for an expired one, after `canceled_at` for
 * a canceled one, which keeps who canceled it.
 *
 * @param requestsRepo - The settlement transaction's repository.
 * @param row - The request as the check read it.
 * @param key - The request and its tenant.
 * @param transferId - The settling transfer.
 * @param blockTime - The payment's block time in seconds, when the chain reported one.
 * @returns The row after the transition, and the status it left; null when none moved.
 */
async function transitionToPaid(
  requestsRepo: PaymentRequestsRepository,
  row: PaymentRequestRow,
  key: PaymentRequestKey,
  transferId: string,
  blockTime: bigint | null
): Promise<PaidTransition> {
  const settlement = { ...key, fulfilledByTransferId: transferId };
  if (row.status === "awaiting_payment") {
    const settled = await requestsRepo.markPaymentRequest({
      ...settlement,
      status: "paid",
      paidLate: isPaidLate(blockTime, row.expires_at),
      chainRead: true,
    });
    if (settled) {
      return { row: settled, from: "awaiting_payment" };
    }
  }
  const current = await reread(requestsRepo, key);
  switch (current.status) {
    case "expired": {
      const converted = await requestsRepo.markExpiredPaymentRequestPaid({
        ...settlement,
        paidLate: isPaidLate(blockTime, current.expires_at),
      });
      return converted
        ? { row: converted, from: "expired" }
        : { row: await reread(requestsRepo, key), from: null };
    }
    case "canceled": {
      const converted = await requestsRepo.markCanceledPaymentRequestPaid({
        ...settlement,
        paidLate: isPaidLate(blockTime, current.canceled_at),
      });
      return converted
        ? { row: converted, from: "canceled" }
        : { row: await reread(requestsRepo, key), from: null };
    }
    case "awaiting_payment":
    case "paid":
      return { row: current, from: null };
    default: {
      const unreachable: never = current.status;
      throw internalError(`Unhandled payment request status ${String(unreachable)}`);
    }
  }
}

function settlementAuditEntry(
  transition: PaidTransition,
  transfer: PaymentTransferRow,
  found: FoundPayment
): SystemAuditLogEntry {
  return {
    organizationId: transition.row.organization_id,
    action: "settle",
    resourceType: "payment_request",
    resourceId: transition.row.id,
    metadata: {
      projectId: transition.row.project_id,
      fromStatus: transition.from,
      paidLate: transition.row.paid_late,
      transferId: transfer.id,
      signature: found.signature,
      slot: found.slot.toString(),
      blockTime: found.blockTime?.toString() ?? null,
      amount: transition.row.amount,
      tokenMint: transition.row.token,
      destination: transition.row.destination_address,
      walletId: transition.row.wallet_id,
    },
  };
}

async function markExpired(
  env: Env,
  row: PaymentRequestRow,
  chainRead: boolean
): Promise<PaymentRequestRow> {
  const key = paymentRequestKey(row);
  const scope = createTenantScope({ organizationId: key.organizationId, projectId: key.projectId });
  return createSystemAuditService(env).logSystemWithin(async (db) => {
    const requestsRepo = createTransactionalPaymentRequestsRepository(db, scope);
    const expired = await requestsRepo.markPaymentRequest({
      ...key,
      status: "expired",
      fulfilledByTransferId: null,
      paidLate: false,
      chainRead,
    });
    return {
      entry: expired === null ? null : expiryAuditEntry(expired),
      result: expired ?? (await reread(requestsRepo, key)),
    };
  });
}

function expiryAuditEntry(expired: PaymentRequestRow): SystemAuditLogEntry {
  return {
    organizationId: expired.organization_id,
    action: "update",
    resourceType: "payment_request",
    resourceId: expired.id,
    metadata: {
      projectId: expired.project_id,
      fromStatus: "awaiting_payment",
      toStatus: "expired",
      expiresAt: expired.expires_at,
      amount: expired.amount,
      tokenMint: expired.token,
      destination: expired.destination_address,
      walletId: expired.wallet_id,
    },
  };
}

async function reread(
  requestsRepo: PaymentRequestsRepository,
  key: PaymentRequestKey
): Promise<PaymentRequestRow> {
  const current = await requestsRepo.getPaymentRequestById(key);
  if (!current) {
    throw internalError("payment request not found after settlement");
  }
  return current;
}

function paymentRequestKey(row: PaymentRequestRow): PaymentRequestKey {
  return { requestId: row.id, organizationId: row.organization_id, projectId: row.project_id };
}

async function recordInboundTransfer(
  paymentsRepo: PaymentsRepository,
  row: PaymentRequestRow,
  projectId: string,
  custodyWalletId: string,
  found: FoundPayment
): Promise<PaymentTransferRow> {
  // The payer's transaction can move other funds too, even the same amount from another sender
  // (ADR 0015). The payment is the verified instruction alone: settle on the movement recorded
  // there, adopting a deposit the sync recorded first, and leave every other movement of the
  // transaction to the deposit sync.
  const recorded = await paymentsRepo.recordObservedInbound({
    organizationId: row.organization_id,
    projectId,
    custodyWalletId,
    walletId: row.wallet_id,
    signature: found.signature,
    instructionIndex: found.instructionIndex,
    innerInstructionIndex: null,
    sourceAddress: found.movement.sourceAddress,
    destinationAddress: row.destination_address,
    token: row.token,
    amount: found.paidAmount,
    slot: found.movement.slot ?? Number(found.slot),
    fee: found.movement.fee,
    occurredAt: found.movement.occurredAt,
  });
  if (recorded !== null) {
    if (!isRecordedPayment(recorded, row)) {
      throw internalError("The movement recorded at the payment's instruction is not this payment");
    }
    return recorded;
  }
  // A transfer SDP made holds the transaction: this payment's own row, as an earlier revision
  // recorded settlements, is adopted; any other operation owns it, and the request never takes it.
  const made = await paymentsRepo.listTransfersBySignatures({
    signatures: [found.signature],
    organizationId: row.organization_id,
    projectId,
  });
  const existing = made.find(
    (transfer) => transfer.recorded_movement === null && isThisPayment(transfer, row)
  );
  if (existing === undefined) {
    throw internalError("An SDP operation owns the payment's transaction");
  }
  const finalized = await paymentsRepo.updateTransfer({
    transferId: existing.id,
    organizationId: row.organization_id,
    projectId,
    expectedStatus: "confirmed",
    status: "finalized",
    slot: Number(found.slot),
    updatedAt: new Date().toISOString(),
  });
  return finalized ?? existing;
}

/**
 * Whether the movement recorded at the verified instruction is this request's: the address,
 * mint and direction it paid, and at least its amount, as validation requires. A movement may
 * have come through a twin wallet at the same address.
 */
function isRecordedPayment(transfer: PaymentTransferRow, row: PaymentRequestRow): boolean {
  return (
    transfer.recorded_movement !== null &&
    transfer.destination_address === row.destination_address &&
    transfer.token === row.token &&
    transfer.type === "transfer" &&
    transfer.direction === "inbound" &&
    // No amount: a withheld fee SDP cannot know, recorded unresolved rather than estimated.
    (transfer.amount === null || atLeast(transfer.amount, row.amount))
  );
}

/** Both are stored decimals: a recorded movement's amount and the request's, checked at creation. */
function atLeast(left: string, right: string): boolean {
  return compareDecimalAmounts(left, right) >= 0;
}

/** Whether a transfer an earlier revision recorded for a settlement is this request's. */
function isThisPayment(transfer: PaymentTransferRow, row: PaymentRequestRow): boolean {
  return (
    transfer.custody_wallet_id === row.custody_wallet_id &&
    transfer.wallet_id === row.wallet_id &&
    transfer.destination_address === row.destination_address &&
    transfer.token === row.token &&
    transfer.type === "transfer" &&
    transfer.direction === "inbound" &&
    transfer.amount !== null &&
    sameAmount(transfer.amount, row.amount)
  );
}

function sameAmount(left: string, right: string): boolean {
  try {
    return compareDecimalAmounts(left, right) === 0;
  } catch {
    return false;
  }
}

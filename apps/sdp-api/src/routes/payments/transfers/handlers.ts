import { compareDecimalAmounts } from "@sdp/payments/decimal";
// biome-ignore lint/style/noRestrictedImports: the transfers list reads wallet signature history through the Helius-first pool
import { createClusterHistoryRpc, createClusterRpc } from "@sdp/rpc/factory";
import {
  confirmTransaction,
  getRecentBlockhash,
  getSignaturesForAddress,
  type SolanaRpc,
} from "@sdp/rpc/solana";
import { assertValidAddress } from "@sdp/solana/address";
import { formatDecimalAmount, parseTokenAmount } from "@sdp/solana/amount";
import {
  buildMeasuredTransactionMessage,
  transactionVersionForSigners,
} from "@sdp/solana/transaction-message";
import type { Action } from "@sdp/types/actions";
import {
  isRampTransferType,
  isSuccessfulPaymentTransferStatus,
  OFFRAMP_DEPOSIT_OUTCOME_TRANSITIONS,
  PAYMENT_TRANSFER_TYPES,
  RAMP_TRANSFER_TYPES,
  TRANSFER_CHAIN_VERDICT_STATUSES,
  type TransferLandingStatus,
  type PaymentTransferStatus as TransferStatus,
  type PaymentTransferType as TransferType,
  transferLandingStatus,
  WALLET_TRANSFER_TYPES,
} from "@sdp/types/payments";
import { SOL_DECIMALS } from "@sdp/types/well-known-tokens";
import {
  type Address,
  address,
  addSignersToTransactionMessage,
  getTransactionEncoder,
  type Instruction,
  type Signature,
  type TransactionSigner,
} from "@solana/kit";
import { partiallySignTransactionMessageWithSigners } from "@solana/signers";
import { getTransferSolInstruction } from "@solana-program/system";
import { z } from "zod";
import { getDb } from "@/db/client";
import { isPostgresUniqueViolation } from "@/db/postgres-utils";
import type { CounterpartyAccountRow } from "@/db/repositories/counterparty-account.repository";
import { OBSERVED_DEPOSIT_STATUS } from "@/db/repositories/observed-movement-insert";
import {
  type CreatePaymentTransferInput,
  generatePaymentTransferId,
  type RecordedMovement,
  type PaymentTransferDirection as TransferDirection,
  type PaymentTransferRow as TransferRow,
} from "@/db/repositories/payments.repository";
import { createPostgresPaymentsRepository } from "@/db/repositories/payments.repository.postgres";
import { getAuth, requireProjectId } from "@/lib/auth";
import { mapSettledWithConcurrency } from "@/lib/concurrency";
import {
  AppError,
  accountFrozen,
  badRequest,
  badRequestQuery,
  conflict,
  type ErrorCode,
  internalError,
  isErrorCode,
  missingAction,
  notFound,
  solanaRpcError,
  transactionFailed,
} from "@/lib/errors";
import { assertCallerMaySignWith } from "@/lib/money-admission";
import { currentMoneyPrincipal } from "@/lib/money-principal";
import { appErrorResponse, paginated, success } from "@/lib/response";
import { getRequestTenantScope } from "@/lib/tenant-scope";
import { type AuthorizeInput, getAuthorized } from "@/middleware/authorize";
import {
  getIdempotencyFingerprint,
  getIdempotencyRecordKey,
  idempotencyFingerprintMatches,
  markIdempotencyCommitted,
  markIdempotencyRecordMismatch,
  markIdempotencyReleased,
} from "@/middleware/idempotency";
import { enforceMeteredQuota } from "@/middleware/metered-quota";
import type { MovementStepInput, RecordAnswer } from "@/middleware/movement-steps";
import { callerMayPerform } from "@/middleware/require-action";
import {
  assertModuleInChannel,
  assertTransferRampProviderInChannel,
  isModuleInChannel,
} from "@/middleware/require-module";
import type { ValidatedBodyContext } from "@/middleware/validate";
import {
  type AppContext,
  getCounterpartyAccountsRepository,
  getPaymentsRepository,
  requestProposalLedger,
} from "@/routes/payments/context";
import { mapTransferRow } from "@/routes/payments/mappers";
import { transferIdParamsSchema } from "@/routes/payments/schemas";
import {
  buildSplTransferInstructions,
  resolveSourceTokenAccount,
  resolveTokenLabel,
  type SplTransferSource,
} from "@/routes/payments/token-accounts";
import {
  admitPaymentStart,
  type ResolvedScope,
  resolveScope,
  resolveWalletByCustodyWalletId,
} from "@/routes/payments/wallets";
import { getLogger } from "@/runtime/logger";
import { describeError, logEvent } from "@/runtime/money-path-events";
import {
  type AuditIntent,
  type AuditLogEntry,
  AuditService,
  type CriticalOutcome,
  criticalOutcomeEntry,
} from "@/services/audit.service";
import type {
  CustodyTransferProposer,
  TransferProposalIntent,
} from "@/services/custody/signing/admitted-transfer-proposer";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import { callerInsufficientFundsError } from "@/services/fee-payment-errors";
import {
  assertPaymentProjectScope,
  isNativePaymentToken,
  normalizePaymentToken,
  type OutboundPaymentOperation,
  resolveOutboundPaymentOperation,
} from "@/services/payment-operation.service";
import { readSolanaCryptoWalletAddress } from "@/services/payments/counterparty-account-resolution";
import { createDepositSyncsRepository, requestDepositSync } from "@/services/payments/deposit-sync";
import { fireblocksProposalBindingSchema } from "@/services/payments/fireblocks-proposal-binding";
import {
  isFireblocksTransfer,
  refreshFireblocksTransfer,
  refuseUnsentTransfer,
  submitProposedTransfer,
} from "@/services/payments/fireblocks-transfer";
import { signWithFreshBlockhash } from "@/services/payments/sign-with-fresh-blockhash";
import { createTransferSignedSubmissionStore } from "@/services/payments/signed-submission";
import { assertNoSolRentShortfall } from "@/services/payments/sol-rent-minimum";
import { SPONSORED_WALLET_FEE_LAMPORTS } from "@/services/payments/sponsored-fee";
import { loadPaymentMint, parseStaticPaymentAmount } from "@/services/payments/token-amount";
import {
  createSponsorshipFeePayment,
  resolveRequestSponsorshipScope,
} from "@/services/sponsorship.service";
import {
  isDefiniteSubmissionError,
  type SignedSubmissionStore,
  submitSponsoredTransaction,
} from "@/services/sponsorship-submission";
import type { CustodyWallet } from "@/services/stores/custody-config.store";
import {
  buildObservedMovementsForSignatures,
  dedupeSignatureHistory,
  MAX_TOKEN_ACCOUNT_SIGNATURE_LOOKUPS,
  resolveWalletTokenAccountAddresses,
  SIGNATURE_HISTORY_LOOKUP_CONCURRENCY,
} from "./observed-transfers";
import { type createTransferSchema, listTransfersQuerySchema } from "./schemas";

/**
 * The fee a new transfer row records before broadcast: a sponsored send's 0, so a row the
 * recovery job confirms keeps it too. A Fireblocks vault pays its own fee, recorded once
 * Fireblocks reports it.
 */
function walletFeeAtCreation(isFireblocks: boolean): number | undefined {
  return isFireblocks ? undefined : SPONSORED_WALLET_FEE_LAMPORTS;
}

async function createTransferRecord(
  c: AppContext,
  input: {
    organizationId: string;
    projectId: string;
    custodyWalletId: string;
    walletId: string;
    /** The contact the transfer pays, when the request named one of its accounts. */
    counterpartyId: string | null;
    sourceAddress: string;
    destinationAddress: string;
    token: string;
    amount: string;
    memo?: string;
    type?: TransferType;
    direction?: TransferDirection;
    status?: TransferStatus;
    serializedTx?: string;
    initiatedByKeyId?: string;
    /**
     * The request's credential-bound record key and the key layer's
     * fingerprint, recorded on the row; `replayFromRecord` answers a retry
     * from them before this runs.
     */
    idempotency: { key: string; fingerprint: string } | null;
    providerData?: Record<string, unknown>;
    custodyProposal: CreatePaymentTransferInput["custodyProposal"];
    /** The network fee the source wallet will pay, when known before broadcast. */
    fee?: number | null;
  }
): Promise<{ row: TransferRow; replayed: boolean }> {
  const idempotencyKey = input.idempotency?.key ?? null;
  const principal = currentMoneyPrincipal();
  if (!principal) {
    throw internalError("A new transfer requires an authenticated money principal");
  }
  try {
    const db = getDb(c.env);
    const repository = createPostgresPaymentsRepository(db, getRequestTenantScope(c));

    const createdRow = await repository.createTransfer({
      id: generatePaymentTransferId(),
      organizationId: input.organizationId,
      projectId: input.projectId,
      custodyWalletId: input.custodyWalletId,
      walletId: input.walletId,
      counterpartyId: input.counterpartyId,
      sourceAddress: input.sourceAddress,
      destinationAddress: input.destinationAddress,
      token: input.token,
      amount: input.amount,
      memo: input.memo ?? null,
      type: input.type ?? "transfer",
      direction: input.direction ?? "outbound",
      status: input.status ?? "pending",
      provider: null,
      providerReference: null,
      deliveryMode: null,
      fiatCurrency: null,
      fiatAmount: null,
      providerData: input.providerData ?? {},
      serializedTx: input.serializedTx ?? null,
      signature: null,
      slot: null,
      fee: input.fee ?? null,
      initiatedByKeyId: input.initiatedByKeyId ?? null,
      initiatedByPrincipal: principal,
      idempotencyKey,
      idempotencyFingerprint: input.idempotency?.fingerprint ?? null,
      custodyProposal: input.custodyProposal,
    });

    if (!createdRow) {
      throw internalError("Failed to create payment transfer record");
    }

    return { row: createdRow, replayed: false };
  } catch (error) {
    if (idempotencyKey && isPostgresUniqueViolation(error)) {
      // A concurrent attempt under this key (a takeover) wrote the row first.
      const existing = await getPaymentsRepository(c).findTransferByIdempotency({
        organizationId: input.organizationId,
        projectId: input.projectId,
        idempotencyKey,
      });
      if (existing) {
        if (
          existing.idempotency_fingerprint === null ||
          !idempotencyFingerprintMatches(c, existing.idempotency_fingerprint)
        ) {
          // Another request's row: refused unstored, so that request's own retry
          // is still answered from it.
          markIdempotencyRecordMismatch(c);
          throw new AppError("IDEMPOTENCY_KEY_REUSED");
        }
        return { row: existing, replayed: true };
      }
    }
    throw error;
  }
}

function fireblocksTransferProposal(
  fireblocks: { intent: TransferProposalIntent } | null
): CreatePaymentTransferInput["custodyProposal"] {
  if (fireblocks === null) return null;
  return {
    provider: "fireblocks",
    binding: fireblocksProposalBindingSchema.parse({
      ...fireblocks.intent,
      version: 1,
      provider: "fireblocks",
    }),
  };
}

type CreateTransferBody = z.output<typeof createTransferSchema>;

interface TransferResolved {
  scope: ResolvedScope;
  operation: OutboundPaymentOperation;
  /** The ramp deposit a `transferId` request funds, in the caller's project, whatever its state. */
  rampTransfer: TransferRow | null;
  /** The contact account `counterpartyAccountId` names, in the caller's project, whatever its state. */
  counterpartyAccount: CounterpartyAccountRow | null;
}

function rampTransferHasOnchainValues(transfer: TransferRow): boolean {
  return (
    transfer.destination_address !== null ||
    transfer.signature !== null ||
    transfer.serialized_tx !== null ||
    transfer.signed_transaction !== null ||
    transfer.last_valid_block_height !== null ||
    transfer.submission_started_at !== null ||
    transfer.slot !== null ||
    transfer.block_time !== null ||
    transfer.fee !== null
  );
}

const rampCryptoDepositSchema = z.object({
  destinationAddress: z.string(),
  amount: z.string(),
});

function getRampCryptoDeposit(transfer: TransferRow) {
  const result = rampCryptoDepositSchema.safeParse(transfer.provider_data.cryptoDeposit);
  return result.success ? result.data : null;
}

/**
 * Refuses a token deposit the source wallet cannot send now. It runs before
 * the claim: a send that fails after it fails the sale for good, while this
 * refusal leaves it awaiting payment for a retry.
 *
 * @returns The source it read, which the send reuses; undefined for SOL.
 */
async function assertRampDepositFunded(
  transfer: TransferRow,
  operation: OutboundPaymentOperation
): Promise<SplTransferSource | undefined> {
  if (isNativePaymentToken(operation.token)) return undefined;
  const mint = assertValidAddress(operation.token, "token");
  const paymentMint = await loadPaymentMint(mint);
  const { tokenProgram, toBaseUnits } = paymentMint;
  const account = await resolveSourceTokenAccount(
    address(operation.sourceWallet.publicKey),
    mint,
    paymentMint
  );
  const source = { ...account, ...paymentMint };
  const needed = toBaseUnits(operation.amount);
  if (!source.frozen && source.amount >= needed) return { ...source, tokenProgram, toBaseUnits };

  const token = resolveTokenLabel(mint);
  const held = formatDecimalAmount(source.amount, source.decimals);
  const neededAmount = formatDecimalAmount(needed, source.decimals);
  logEvent("info", {
    event: "sdp_api_ramp_deposit_refused",
    reason: source.frozen ? "account_frozen" : "insufficient_balance",
    provider: transfer.provider,
    organization_id: transfer.organization_id,
    project_id: transfer.project_id,
    transfer_id: transfer.id,
    token_mint: mint,
    held,
    needed: neededAmount,
  });
  if (source.frozen) {
    throw accountFrozen(`Source wallet's ${token} account is frozen`);
  }
  throw new AppError(
    "INSUFFICIENT_TOKEN_BALANCE",
    `Source wallet holds ${held} ${token}; this deposit needs ${neededAmount} ${token}`,
    { held, needed: neededAmount }
  );
}

async function updateOnchainTransferForRamp(
  c: AppContext,
  input: {
    /** The deposit row authorize loaded in the caller's project. */
    existing: TransferRow;
    scope: ResolvedScope;
    operation: OutboundPaymentOperation;
    destinationAddress: string;
    idempotency: { key: string; fingerprint: string } | null;
  }
): Promise<{ row: TransferRow; splSource: SplTransferSource | undefined }> {
  const { existing, scope, operation, destinationAddress } = input;
  const tenant = {
    transferId: existing.id,
    organizationId: scope.auth.organizationId,
    projectId: requireProjectId(c),
  };
  // A provider the release channel leaves out is off completely: never fund its deposits.
  assertTransferRampProviderInChannel(c, existing);

  const deposit = getRampCryptoDeposit(existing);
  if (
    existing.type !== "offramp" ||
    existing.direction !== "outbound" ||
    existing.custody_wallet_id !== operation.sourceWallet.id ||
    existing.wallet_id !== operation.sourceWallet.walletId ||
    existing.source_address !== operation.sourceWallet.publicKey ||
    existing.token !== operation.token ||
    existing.amount === null ||
    compareDecimalAmounts(existing.amount, operation.amount) !== 0 ||
    !deposit ||
    deposit.destinationAddress !== destinationAddress ||
    compareDecimalAmounts(deposit.amount, operation.amount) !== 0
  ) {
    throw badRequest("Transfer does not match the off-ramp deposit instruction");
  }
  if (rampTransferHasOnchainValues(existing)) {
    throw conflict("Ramp transfer already has an on-chain transaction");
  }
  // A provider that failed or expired the sale no longer takes this deposit.
  if (existing.status !== "awaiting_payment") {
    throw conflict(`Ramp transfer is no longer awaiting payment (status: ${existing.status})`);
  }
  const splSource = await assertRampDepositFunded(existing, operation);

  const db = getDb(c.env);
  const updated = await createPostgresPaymentsRepository(
    db,
    getRequestTenantScope(c)
  ).updateOnchainTransferForRamp({
    ...tenant,
    custodyWalletId: operation.sourceWallet.id,
    walletId: operation.sourceWallet.walletId,
    sourceAddress: operation.sourceWallet.publicKey,
    destinationAddress,
    token: operation.token,
    amount: operation.amount,
    initiatedByKeyId: scope.auth.id,
    idempotency: input.idempotency,
    updatedAt: new Date().toISOString(),
  });
  if (!updated) {
    throw conflict("Ramp transfer already has an on-chain transaction");
  }
  return { row: updated, splSource };
}

/**
 * The create-transfer access check (HOO-1918, ADR 0009): the caller may move
 * money from the named source wallet, read fresh, in its own project, and a
 * named contact account is in that project. It runs before the Idempotency-Key
 * is claimed, so a replay passes exactly these checks. A wallet deactivated, or
 * an account archived, since a request ran still passes here (a replay moves
 * nothing); admission refuses new work on either.
 *
 * @returns The resolved scope, outbound operation and named contact account, for the later steps.
 */
export async function authorizeTransfer(
  c: AppContext,
  input: AuthorizeInput
): Promise<TransferResolved> {
  // SAFETY: mounted after validateBody(createTransferSchema).
  const body = input.body as CreateTransferBody;
  const scope = await resolveScope(c, body.sourceCustodyWalletId);
  assertPaymentProjectScope(body.projectId, requireProjectId(c));
  const operation = resolveOutboundPaymentOperation({
    wallets: scope.wallets,
    sourceCustodyWalletId: body.sourceCustodyWalletId,
    destination: body.destination,
    token: body.token,
    amount: body.amount,
  });
  // The custody signer refuses a wallet outside the key's scope (HOO-2099)
  // or of a purpose that may not send (APE-371). Refusing here as well,
  // before the key is claimed, keeps a refused start from writing a failed
  // transfer row and an Idempotency-Key that would replay that failure.
  assertCallerMaySignWith(scope.auth, operation.sourceWallet, "payments.transfer");
  // A ramp deposit the request funds is named by id: it must be in the
  // project before the key is claimed, so a wrong id is never stored as a 404.
  let rampTransfer: TransferRow | null = null;
  if (body.transferId) {
    rampTransfer = await getPaymentsRepository(c).getTransferById({
      transferId: body.transferId,
      organizationId: scope.auth.organizationId,
      projectId: requireProjectId(c),
    });
    if (!rampTransfer) throw notFound("Ramp transfer");
  }
  // A contact account is named the same way: in the project, any status, as a batch checks its
  // recipients. A ramp deposit already carries its counterparty, so the two never combine.
  let counterpartyAccount: CounterpartyAccountRow | null = null;
  if (body.counterpartyAccountId) {
    if (body.transferId) {
      throw badRequest("counterpartyAccountId cannot be combined with transferId");
    }
    const [account] = await getCounterpartyAccountsRepository(
      c
    ).listCounterpartyAccountsByIdsInProject({
      counterpartyAccountIds: [body.counterpartyAccountId],
      organizationId: scope.auth.organizationId,
      projectId: requireProjectId(c),
      status: "any",
    });
    if (!account) throw notFound(`Counterparty account ${body.counterpartyAccountId}`);
    counterpartyAccount = account;
  }
  return { scope, operation, rampTransfer, counterpartyAccount };
}

/**
 * Checks, as new work, that the contact account a transfer names can still be paid at its
 * destination: active (archived since is a 404, as for a batch recipient), a Solana wallet,
 * and the very address the request sends to, so the record never ties a payment to a contact
 * it did not go to.
 *
 * @param account - The account authorize loaded.
 * @param destination - The request's destination address.
 * @throws AppError 404 when the account is no longer active, 400 when it is not the destination's.
 */
function assertCounterpartyAccountPaysDestination(
  account: CounterpartyAccountRow,
  destination: string
): void {
  if (account.status !== "active") throw notFound(`Counterparty account ${account.id}`);
  if (account.account_kind !== "crypto_wallet") {
    throw badRequest("counterpartyAccountId must be a crypto wallet account");
  }
  if (readSolanaCryptoWalletAddress(account.details) !== destination) {
    throw badRequest("destination must be the address of the counterpartyAccountId account");
  }
}

/**
 * Admits a new transfer: the ramp provider is still in the release channel,
 * and the custody runtime takes the wallet (active, provider usable). State,
 * so it runs after the replay exits.
 */
export async function admitTransferExecution(
  c: AppContext,
  input: MovementStepInput<TransferResolved>
): Promise<void> {
  const { rampTransfer, counterpartyAccount } = input.authorized;
  if (rampTransfer) {
    // An excluded provider's deposit is never funded.
    assertTransferRampProviderInChannel(c, rampTransfer);
  }
  if (counterpartyAccount) {
    assertCounterpartyAccountPaysDestination(
      counterpartyAccount,
      input.authorized.operation.destinationAddress
    );
  }
  await admitPaymentStart(c, input.authorized.operation.sourceWallet, "payments.transfer");
}

/**
 * Answers a create-transfer request from its row (HOO-1918): after a takeover
 * of a crashed attempt, or once the shared record has expired. It reads the
 * validated request and what authorize resolved only, never RPC, so a request
 * that already ran is always answered.
 *
 * - A keyed transfer: the row recorded under this key with the same fingerprint.
 * - Funding a ramp deposit (`transferId`): the deposit row once funded, so a
 *   retry after a crash is answered with it instead of a 409 "already has an
 *   on-chain transaction". The key that funded it is compared by the
 *   fingerprint it recorded (other terms, a changed memo, are a 422); another
 *   key is answered when it names the same deposit.
 */
export async function findTransferRecordReplay(
  c: AppContext,
  input: MovementStepInput<TransferResolved>,
  recordKey: string
): Promise<RecordAnswer | null> {
  // SAFETY: mounted after validateBody(createTransferSchema).
  const body = input.body as CreateTransferBody;
  const { scope, operation, rampTransfer: existing } = input.authorized;
  if (body.transferId) {
    if (!existing || !rampTransferHasOnchainValues(existing)) return null;
    if (existing.idempotency_key === recordKey && existing.idempotency_fingerprint !== null) {
      // This key funded the deposit: the step compares the fingerprint it
      // recorded, as for any keyed transfer, so other terms are a 422.
      return {
        fingerprint: existing.idempotency_fingerprint,
        respond: () => replayTransferRow(c, existing),
      };
    }
    if (
      existing.idempotency_key !== recordKey &&
      existing.custody_wallet_id === operation.sourceWallet.id &&
      existing.destination_address === body.destination &&
      existing.token === operation.token &&
      existing.amount !== null &&
      compareDecimalAmounts(existing.amount, operation.amount) === 0
    ) {
      // Another request funded it: answered with the deposit it asked for.
      return { fingerprint: null, respond: () => replayTransferRow(c, existing) };
    }
    return null;
  }

  const row = await getPaymentsRepository(c).findTransferByIdempotency({
    organizationId: scope.auth.organizationId,
    projectId: requireProjectId(c),
    idempotencyKey: recordKey,
  });
  if (row === null || row.idempotency_fingerprint === null) return null;
  return { fingerprint: row.idempotency_fingerprint, respond: () => replayTransferRow(c, row) };
}

async function updateTransferRecord(
  c: AppContext,
  transfer: TransferRow,
  patch: {
    /** Where a wallet send lands; a funded off-ramp deposit takes its ramp transition instead. */
    status: keyof typeof OFFRAMP_DEPOSIT_OUTCOME_TRANSITIONS;
    signature?: string | null;
    serializedTx?: string | null;
    slot?: number | null;
    blockTime?: string | null;
    fee?: number | null;
    error?: string | null;
    /** The error code the request is answered with, kept for a replay of a failed row. */
    failureCode?: ErrorCode;
  }
): Promise<
  { outcome: "updated"; row: TransferRow } | { outcome: "settled_concurrently"; row: TransferRow }
> {
  const repository = getPaymentsRepository(c);
  const change = {
    transferId: transfer.id,
    organizationId: transfer.organization_id,
    projectId: transfer.project_id,
    signature: patch.signature,
    serializedTx: patch.serializedTx,
    slot: patch.slot,
    blockTime: patch.blockTime,
    fee: patch.fee,
    error: patch.error,
    providerData:
      patch.failureCode === undefined ? undefined : executionFailureData(patch.failureCode),
    updatedAt: new Date().toISOString(),
  };

  const updated = isRampTransferType(transfer.type)
    ? await repository.transitionRampTransfer({
        ...change,
        transition: OFFRAMP_DEPOSIT_OUTCOME_TRANSITIONS[patch.status],
      })
    : await repository.updateTransfer({
        ...change,
        expectedStatus: "processing",
        status: patch.status,
      });

  if (updated) {
    return { outcome: "updated", row: updated };
  }
  if (!isRampTransferType(transfer.type) && patch.status === "finalized") {
    const upgraded = await repository.updateTransfer({
      ...change,
      expectedStatus: "confirmed",
      status: "finalized",
    });
    if (upgraded) {
      return { outcome: "updated", row: upgraded };
    }
  }

  const current = await repository.getTransferById({
    transferId: transfer.id,
    organizationId: transfer.organization_id,
    projectId: transfer.project_id,
  });
  if (!current) {
    throw internalError("Payment transfer record not found for update");
  }

  return { outcome: "settled_concurrently", row: current };
}

function resolveTransferUpdateResult(
  result: Awaited<ReturnType<typeof updateTransferRecord>>
): TransferRow {
  if (result.outcome === "updated") return result.row;
  if (TRANSFER_CHAIN_VERDICT_STATUSES.some((status) => status === result.row.status)) {
    return result.row;
  }
  throw conflict("Payment transfer was concurrently updated without a chain verdict");
}

/** A chain verdict or preflight simulation proves this exact transaction cannot land. */
function isDefiniteExecutionFailure(error: unknown): boolean {
  return (
    isDefiniteSubmissionError(error) || mapTransferExecutionError(error).code === "ACCOUNT_FROZEN"
  );
}

function logSubmittedUnconfirmed(transfer: TransferRow, signature: string | null, error: unknown) {
  logEvent("warn", {
    event: "sdp_api_payment_submission_unresolved",
    flow: "single",
    reason: "submission_unconfirmed",
    organization_id: transfer.organization_id,
    project_id: transfer.project_id,
    transfer_id: transfer.id,
    transfer_type: transfer.type,
    signature,
    error: error instanceof Error ? error.message : String(error),
  });
}

/** The open audit intent a failed send closes, and the outcome it closes with. */
interface ClosingTransferAudit {
  service: AuditService;
  intent: AuditIntent;
  outcome: CriticalOutcome;
}

/**
 * An off-ramp deposit that failed before SDP recorded signed bytes moved
 * nothing, so its sale goes back to awaiting the deposit instead of failing.
 * False when the row holds anything a broadcast could have used. With `audit`,
 * the release and the attempt's audit outcome commit in one ledger transaction:
 * a released row is claimable again, and the next claim records its own intent
 * over this one. A ledger failure keeps the claim, and the caller fails the row.
 */
async function releaseUnsentRampDeposit(
  c: AppContext,
  transfer: TransferRow,
  cause: unknown,
  audit?: ClosingTransferAudit
): Promise<boolean> {
  if (transfer.type !== "offramp") return false;
  const release = {
    transferId: transfer.id,
    organizationId: transfer.organization_id,
    projectId: transfer.project_id,
    updatedAt: new Date().toISOString(),
  };
  let released: TransferRow | null;
  if (audit === undefined) {
    released = await getPaymentsRepository(c).releaseOfframpDepositClaim(release);
  } else {
    try {
      released = await audit.service.logWithin(c, async (tx) => {
        const payments = createPostgresPaymentsRepository(tx, getRequestTenantScope(c));
        const row = await payments.releaseOfframpDepositClaim(release);
        const closed =
          row !== null &&
          (await payments.closeTransferAuditIntent({
            transferId: transfer.id,
            organizationId: transfer.organization_id,
            projectId: transfer.project_id,
            auditIntentId: audit.intent.id,
          }));
        return {
          entry: closed ? criticalOutcomeEntry(audit.intent, audit.outcome) : null,
          result: row,
        };
      });
    } catch (error) {
      logEvent("warn", {
        event: "sdp_api_ramp_deposit_release_unaudited",
        provider: transfer.provider,
        organization_id: transfer.organization_id,
        project_id: transfer.project_id,
        transfer_id: transfer.id,
        ...describeError(error),
      });
      return false;
    }
  }
  if (released === null) return false;
  markIdempotencyReleased(c);
  logEvent("warn", {
    event: "sdp_api_ramp_deposit_released",
    provider: transfer.provider,
    organization_id: transfer.organization_id,
    project_id: transfer.project_id,
    transfer_id: transfer.id,
    ...describeError(cause),
  });
  return true;
}

/**
 * A failure after the durable start marker remains processing for chain
 * reconciliation, and the request answers with the row as it stands now, so a
 * verdict reconciliation already wrote is what the caller sees (APE-892): a
 * success closes the audit intent like a concurrent verdict, and a failure
 * answers exactly as a later replay of the row would.
 * Before that marker, no broadcast was possible and the
 * transfer can fail normally; an unsigned off-ramp deposit is released,
 * closing `audit`'s intent with the release.
 */
async function settleTransferExecutionFailure(
  c: AppContext,
  transfer: TransferRow,
  recorder: { submittedRow(): Promise<TransferRow | null> },
  error: unknown,
  toPayload: (row: TransferRow) => Record<string, unknown>,
  onConcurrentChainVerdict?: (settled: TransferRow) => Promise<void>,
  audit?: Omit<ClosingTransferAudit, "outcome">
): Promise<Response> {
  const submitted = await recorder.submittedRow();
  if (submitted && !isDefiniteExecutionFailure(error)) {
    logSubmittedUnconfirmed(transfer, submitted.signature, error);
    const current = await getPaymentsRepository(c).getTransferById({
      transferId: transfer.id,
      organizationId: transfer.organization_id,
      projectId: transfer.project_id,
    });
    if (!current) {
      throw internalError("Payment transfer record not found after submission");
    }
    if (current.status === "failed") {
      throw failedTransferError(current);
    }
    if (isSuccessfulPaymentTransferStatus(current.status)) {
      await onConcurrentChainVerdict?.(current);
    }
    return success(c, toPayload(current));
  }
  const message = error instanceof Error ? error.message : "Unknown transfer error";
  const answer = mapTransferExecutionError(error);
  if (
    submitted === null &&
    (await releaseUnsentRampDeposit(
      c,
      transfer,
      error,
      audit && { ...audit, outcome: { status: "failure", metadata: { error: message } } }
    ))
  ) {
    throw answer;
  }
  const settled = resolveTransferUpdateResult(
    await updateTransferRecord(c, transfer, {
      status: "failed",
      error: message,
      signature: submitted?.signature,
      blockTime: null,
      // A replay of the row answers with this same error (HOO-1918).
      failureCode: answer.code,
    })
  );
  if (settled.status !== "failed") {
    await onConcurrentChainVerdict?.(settled);
    return success(c, toPayload(settled));
  }
  throw answer;
}

/**
 * Maps a transfer execution failure to the `AppError` the route should
 * surface. `AppError`s thrown deeper in the stack (e.g. on-chain confirmation
 * failures) pass through unchanged. Failures whose message carries the SPL
 * Token / Token-2022 `AccountFrozen` program error — Kora surfaces simulation
 * rejections as `custom program error: 0x11` (decimal code 17), the hex form
 * from the JSON-RPC preflight response, not `@solana/kit`'s own decimal `#17`
 * `SolanaError` formatting — are surfaced as the existing 400 `ACCOUNT_FROZEN`
 * error instead of an opaque 502; anything else falls back to the generic
 * `SOLANA_RPC_ERROR`.
 */
export function mapTransferExecutionError(error: unknown): AppError {
  if (error instanceof AppError) {
    return error;
  }
  const message = error instanceof Error ? error.message : "Unknown transfer error";
  const programErrorCode = /custom program error: (0x[0-9a-f]+)/i.exec(message)?.[1].toLowerCase();
  return programErrorCode === "0x11" ? accountFrozen(message) : solanaRpcError(message);
}

async function executeSponsoredTransfer(
  c: AppContext,
  params: {
    sourceWallet: CustodyWallet;
    submissionStore: SignedSubmissionStore;
    landingStatus: TransferLandingStatus;
    buildInstructions: (context: {
      signer: TransactionSigner;
      feePayer: Address;
      rpc: SolanaRpc;
    }) => Promise<readonly Instruction[]>;
  }
): Promise<{ signature: string; slot: number | null; blockTime: string | null }> {
  const auth = getAuth(c);
  const custody = new CustodyRuntimeTargets(getDb(c.env), c.env);
  const signer = await custody.signer<"payments">(
    {
      organizationId: auth.organizationId,
      projectId: requireProjectId(c),
      custodyWalletId: params.sourceWallet.id,
    },
    "payments.transfer"
  );

  if (signer.address !== params.sourceWallet.publicKey) {
    throw badRequest("Resolved signing wallet does not match source wallet");
  }

  const rpc = createClusterRpc();
  const feePayment = createSponsorshipFeePayment<"payments">(
    c.env,
    resolveRequestSponsorshipScope(c),
    "payments.transfer",
    { custodyWalletId: params.sourceWallet.id }
  );
  const feePayer = await feePayment.getFeePayer();
  const instructions = await params.buildInstructions({ signer, feePayer, rpc });
  const { blockhash, lastValidBlockHeight } = await getRecentBlockhash(rpc, "confirmed");

  const message = addSignersToTransactionMessage(
    [signer],
    await buildMeasuredTransactionMessage(rpc, {
      feePayer,
      lifetime: { blockhash, lastValidBlockHeight },
      instructions,
      version: transactionVersionForSigners([signer]),
    })
  );

  const partiallySigned = await signWithFreshBlockhash({
    blockhash,
    sign: () => partiallySignTransactionMessageWithSigners(message),
  });
  const txEncoder = getTransactionEncoder();
  const txBytes = new Uint8Array(txEncoder.encode(partiallySigned));
  let signature: Signature;
  try {
    signature = await submitSponsoredTransaction({
      feePayment,
      rpc,
      transaction: txBytes,
      lastValidBlockHeight,
      store: params.submissionStore,
    });
  } catch (error) {
    // The sponsor simulates before it signs: a source wallet short of funds
    // is the caller's to fix, not an upstream failure (HOO-2621).
    throw callerInsufficientFundsError(error, instructions) ?? error;
  }

  const confirmation = await confirmTransaction(rpc, signature, {
    commitment: params.landingStatus,
  });

  if (confirmation.err) {
    throw transactionFailed("Transfer failed on-chain");
  }

  return {
    signature,
    slot: Number(confirmation.slot),
    blockTime: null,
  };
}

async function executeSolTransfer(
  c: AppContext,
  sourceWallet: CustodyWallet,
  destinationAddress: Address,
  amount: string,
  submissionStore: SignedSubmissionStore,
  landingStatus: TransferLandingStatus
): Promise<{ signature: string; slot: number | null; blockTime: string | null }> {
  const lamports = parseTokenAmount(amount, SOL_DECIMALS);
  if (lamports <= 0n) {
    throw badRequest("Transfer amount must be greater than zero");
  }
  return executeSponsoredTransfer(c, {
    sourceWallet,
    submissionStore,
    landingStatus,
    buildInstructions: async ({ signer }) => [
      getTransferSolInstruction({
        source: signer,
        destination: destinationAddress,
        amount: lamports,
      }),
    ],
  });
}

async function executeSplTransfer(
  c: AppContext,
  sourceWallet: CustodyWallet,
  destinationAddress: Address,
  mintAddress: Address,
  amount: string,
  submissionStore: SignedSubmissionStore,
  source: SplTransferSource | undefined,
  landingStatus: TransferLandingStatus
): Promise<{ signature: string; slot: number | null; blockTime: string | null }> {
  return executeSponsoredTransfer(c, {
    sourceWallet,
    submissionStore,
    landingStatus,
    buildInstructions: async ({ signer, feePayer }) => {
      const { createDestinationAtaInstruction, transferInstruction } =
        await buildSplTransferInstructions({
          authority: signer,
          destination: destinationAddress,
          mint: mintAddress,
          amount,
          ataRentPayer: feePayer,
          source,
        });
      return [createDestinationAtaInstruction, transferInstruction];
    },
  });
}

function buildTransferReplayPayload(replay: TransferRow) {
  return { transfer: mapTransferRow(replay) };
}

/** Where a failed transfer keeps the error code its request was answered with. */
const EXECUTION_FAILURE_KEY = "executionFailure";

function executionFailureData(code: ErrorCode): Record<string, unknown> {
  return { [EXECUTION_FAILURE_KEY]: { code } };
}

/**
 * Answers a request from the transfer row its key wrote (HOO-1918). A failed
 * transfer answers with the error its request got (the same status and code),
 * never a 200: the key is spent on that failure, so the message says to retry
 * with a new Idempotency-Key.
 */
function replayTransferRow(c: AppContext, row: TransferRow): Response {
  if (row.status !== "failed") {
    return success(c, buildTransferReplayPayload(row));
  }
  // Returned, not thrown: replayFromRecord marks the Response the finder builds.
  return appErrorResponse(c, failedTransferError(row));
}

/**
 * The code a failed transfer row recorded, or `TRANSACTION_FAILED` for a row
 * the reconciler failed from the chain, which records none.
 *
 * @param row - A transfer row whose status is `failed`.
 * @returns The error code the row answers with.
 */
function recordedFailureCode(row: TransferRow): ErrorCode {
  const recorded = row.provider_data[EXECUTION_FAILURE_KEY];
  const recordedCode =
    typeof recorded === "object" && recorded !== null && "code" in recorded
      ? recorded.code
      : undefined;
  return isErrorCode(recordedCode) ? recordedCode : "TRANSACTION_FAILED";
}

/**
 * The error a failed transfer row answers with: the code its request recorded,
 * or `TRANSACTION_FAILED` for a row the reconciler failed from the chain.
 *
 * @param row - A transfer row whose status is `failed`.
 * @returns The error a replay of the row's key answers with.
 */
function failedTransferError(row: TransferRow): AppError {
  return new AppError(
    recordedFailureCode(row),
    `${(row.error ?? "The transfer failed").replace(/\.$/, "")}. This Idempotency-Key belongs to a transfer that failed; send the request again with a new Idempotency-Key to try again.`,
    { transferId: row.id, status: row.status }
  );
}

function transferMatchesSearch(row: TransferRow, search: string): boolean {
  const normalizedSearch = search.toLowerCase();
  return [
    row.id,
    row.signature,
    row.provider_reference,
    row.source_address,
    row.destination_address,
    row.memo,
    row.counterparty_id,
    row.counterparty_display_name,
  ].some((value) => value?.toLowerCase().includes(normalizedSearch));
}

function compareTransferRows(
  left: TransferRow,
  right: TransferRow,
  sortBy: "amount" | "createdAt" | "status" | "updatedAt",
  sortDirection: "asc" | "desc"
): number {
  let primaryComparison: number;

  if (sortBy === "amount") {
    const leftAmount = left.amount?.trim() || null;
    const rightAmount = right.amount?.trim() || null;
    if (leftAmount === null || rightAmount === null) {
      if (leftAmount === rightAmount) {
        primaryComparison = 0;
      } else {
        return leftAmount === null ? 1 : -1;
      }
    } else {
      primaryComparison = compareDecimalAmounts(leftAmount, rightAmount);
    }
  } else if (sortBy === "status") {
    primaryComparison = left.status.localeCompare(right.status);
  } else if (sortBy === "updatedAt") {
    primaryComparison = left.updated_at.localeCompare(right.updated_at);
  } else {
    primaryComparison = left.created_at.localeCompare(right.created_at);
  }

  if (primaryComparison !== 0) {
    return sortDirection === "asc" ? primaryComparison : -primaryComparison;
  }

  const createdAtComparison = right.created_at.localeCompare(left.created_at);
  return createdAtComparison || right.id.localeCompare(left.id);
}

async function failUnauditedTransfer(
  c: AppContext,
  transfer: TransferRow,
  proposing: boolean,
  cause: unknown
): Promise<void> {
  const error = "Audit ledger admission failed before execution";
  const failureCode = cause instanceof AppError ? cause.code : "INTERNAL_ERROR";
  if (!proposing) {
    await updateTransferRecord(c, transfer, { status: "failed", error, failureCode });
    return;
  }
  // A proposing payment's proposal fails with it, or recovery would keep polling for it. The
  // refusal is itself audited, so an audit outage can refuse it too: the request keeps its own
  // error, and recovery settles the unsent proposal once its creation grace has passed.
  try {
    await refuseUnsentTransfer(requestProposalLedger(c), transfer, {
      error,
      providerData: executionFailureData(failureCode),
    });
  } catch (refusal) {
    logEvent("warn", {
      event: "sdp_api_unaudited_transfer_refusal_failed",
      provider: transfer.provider,
      organization_id: transfer.organization_id,
      project_id: transfer.project_id,
      transfer_id: transfer.id,
      ...describeError(refusal),
    });
  }
}

async function executeProposedTransfer(
  c: AppContext,
  transfer: TransferRow,
  proposer: CustodyTransferProposer,
  auditService: AuditService,
  auditIntent: Awaited<ReturnType<AuditService["beginCritical"]>>
) {
  // Once claimed, an ambiguous provider response must never enter the local
  // transaction failure/rebroadcast path. The durable provider intent owns recovery.
  let updated: TransferRow;
  try {
    updated = await submitProposedTransfer(
      requestProposalLedger(c, auditService),
      transfer,
      proposer
    );
  } catch (error) {
    // A refusal already closed the intent with its failed write; this covers anything earlier.
    await completeTransferAudit(c, auditService, transfer, auditIntent, {
      status: "failure",
      metadata: { status: "failed" },
    });
    throw error;
  }
  // A terminal write closed the audit intent in its own transaction. A proposal awaiting
  // approval in Fireblocks leaves it open: the read or the cron that settles the payment closes
  // it with the real outcome, as the pending-transfer job does for an ambiguous signed send.
  // The same code a replay of the key reads, so a confirmed policy block answers
  // 422 CUSTODY_POLICY_REFUSED both times (HOO-2478).
  if (updated.status === "failed")
    throw new AppError(
      recordedFailureCode(updated),
      updated.error ?? "Fireblocks refused the transfer"
    );
  return success(c, { transfer: mapTransferRow(updated) });
}

/**
 * Opens a transfer's critical audit intent and records it on the row in the
 * same ledger transaction, so the job that later settles an ambiguous
 * submission finds and closes it. A row not ready to send records nothing and
 * refuses the send.
 */
async function beginTransferAudit(
  c: AppContext,
  auditService: AuditService,
  transfer: TransferRow,
  entry: AuditLogEntry
): Promise<AuditIntent> {
  const intent = await auditService.beginCriticalWithin(c, entry, (tx, auditIntentId) =>
    createPostgresPaymentsRepository(tx, getRequestTenantScope(c)).recordTransferAuditIntent({
      transferId: transfer.id,
      organizationId: transfer.organization_id,
      projectId: transfer.project_id,
      auditIntentId,
    })
  );
  if (intent === null) {
    throw internalError("Payment transfer was not ready to record its audit intent");
  }
  return intent;
}

/**
 * Closes the transfer's audit intent unless the pending-transfer job already
 * did: the outcome commits with clearing the row's open intent, so of the
 * request and the job only the first appends one. Best-effort like
 * `completeCritical`: a ledger failure leaves the intent open for the job or
 * for reconciliation.
 */
async function completeTransferAudit(
  c: AppContext,
  auditService: AuditService,
  transfer: TransferRow,
  intent: AuditIntent,
  outcome: CriticalOutcome = {}
): Promise<void> {
  try {
    await auditService.logWithin(c, async (tx) => {
      const claimed = await createPostgresPaymentsRepository(
        tx,
        getRequestTenantScope(c)
      ).closeTransferAuditIntent({
        transferId: transfer.id,
        organizationId: transfer.organization_id,
        projectId: transfer.project_id,
        auditIntentId: intent.id,
      });
      return { entry: claimed ? criticalOutcomeEntry(intent, outcome) : null, result: undefined };
    });
  } catch (error) {
    getLogger().error(
      {
        event: "audit_critical_outcome_persistence_failed",
        auditIntentId: intent.id,
        targetAction: intent.entry.action,
        targetResourceType: intent.entry.resourceType,
        targetResourceId: intent.entry.resourceId ?? null,
        error,
      },
      "Critical operation outcome was not persisted; durable audit intent requires reconciliation"
    );
  }
}

/**
 * One waist for every custody wallet (PRO-2435 D2): a wallet whose provider builds and sends its
 * own transfers resolves to a proposer through the same prelude a signer gets, and its intent is
 * bound before the row; every other wallet signs.
 */
async function resolveTransferProposal(
  c: AppContext,
  operation: TransferResolved["operation"]
): Promise<
  | { kind: "signer" }
  | {
      kind: "transfer_proposer";
      proposer: CustodyTransferProposer;
      fireblocks: Awaited<ReturnType<CustodyTransferProposer["prepare"]>>;
    }
> {
  const custody = new CustodyRuntimeTargets(getDb(c.env), c.env);
  const handle = await custody.transferHandle<"payments">(
    {
      organizationId: getAuth(c).organizationId,
      projectId: requireProjectId(c),
      custodyWalletId: operation.sourceWallet.id,
    },
    "payments.transfer"
  );
  switch (handle.kind) {
    case "signer":
      return handle;
    case "transfer_proposer": {
      const { proposer } = handle;
      // The same identity check a signer gets: the resolved wallet is the one authorize admitted.
      if (proposer.address !== operation.sourceAddress)
        throw conflict("Fireblocks source wallet changed");
      const fireblocks = await proposer.prepare({
        token: operation.token,
        amount: operation.amount,
        native: isNativePaymentToken(operation.token),
      });
      return { kind: "transfer_proposer", proposer, fireblocks };
    }
    default: {
      const unhandled: never = handle;
      throw new Error(`Unhandled transfer handle: ${JSON.stringify(unhandled)}`);
    }
  }
}

export async function createTransfer(c: ValidatedBodyContext<typeof createTransferSchema>) {
  const body = c.req.valid("json");
  const { scope, operation, rampTransfer, counterpartyAccount } =
    getAuthorized<TransferResolved>(c);
  // The credential-bound record key (ADR 0009), never the raw client key.
  const recordKey = getIdempotencyRecordKey(c);
  const fingerprint = getIdempotencyFingerprint(c);
  const idempotency =
    recordKey !== undefined && fingerprint !== undefined ? { key: recordKey, fingerprint } : null;
  const execution = await resolveTransferProposal(c, operation);
  const fireblocks = execution.kind === "transfer_proposer" ? execution.fireblocks : null;
  // Reject unsupported Fireblocks mints before attempting an unused Solana read.
  // Before the row: a too-precise amount is the caller's 400, never a failed transfer.
  await parseStaticPaymentAmount(operation.amount, assertValidAddress(operation.token, "token"));
  if (fireblocks && body.transferId)
    throw badRequest("Fireblocks native transfers currently support direct wallet payments only");
  // Before the row, so the refusal is unstored and the same key runs again once it clears.
  // Fireblocks builds and sends its own native transfers; SDP reads no chain state for them.
  if (!fireblocks && isNativePaymentToken(operation.token)) {
    await assertNoSolRentShortfall(
      {
        source: assertValidAddress(operation.sourceWallet.publicKey, "source"),
        payments: [
          {
            index: 0,
            destination: operation.destinationAddress,
            lamports: parseTokenAmount(operation.amount, SOL_DECIMALS),
          },
        ],
      },
      "transfer"
    );
  }

  const rampClaim = rampTransfer
    ? await updateOnchainTransferForRamp(c, {
        existing: rampTransfer,
        scope,
        operation,
        destinationAddress: body.destination,
        idempotency,
      })
    : null;
  const { row: transfer, replayed } = rampClaim
    ? { row: rampClaim.row, replayed: false }
    : await createTransferRecord(c, {
        organizationId: scope.auth.organizationId,
        projectId: requireProjectId(c),
        custodyWalletId: operation.sourceWallet.id,
        walletId: operation.sourceWallet.walletId,
        counterpartyId: counterpartyAccount ? counterpartyAccount.counterparty_id : null,
        sourceAddress: operation.sourceWallet.publicKey,
        destinationAddress: body.destination,
        token: operation.token,
        amount: operation.amount,
        memo: body.memo,
        status: "processing",
        initiatedByKeyId: scope.auth.id,
        idempotency,
        custodyProposal: fireblocksTransferProposal(fireblocks),
        fee: walletFeeAtCreation(fireblocks !== null),
      });

  if (replayed) {
    return replayTransferRow(c, transfer);
  }
  // The row exists under the key: from here every answer is the request's own,
  // stored for its retries even when it is a 400 or 409.
  markIdempotencyCommitted(c);

  const submissionStore = createTransferSignedSubmissionStore(getPaymentsRepository(c), transfer);
  const landingStatus = transferLandingStatus(transfer.type);
  // The tamper-evident ledger admits the movement before any bytes can reach
  // the chain; a submission whose confirmation never lands leaves the intent
  // unresolved, which is exactly the state reconciliation pages on.
  const auditService = new AuditService(getDb(c.env));
  let auditIntent: Awaited<ReturnType<AuditService["beginCritical"]>>;
  try {
    auditIntent = await beginTransferAudit(c, auditService, transfer, {
      action: "transfer",
      resourceType: "payment_transfer",
      resourceId: transfer.id,
      metadata: {
        custodyWalletId: operation.sourceWallet.id,
        walletId: operation.sourceWallet.walletId,
        sourceAddress: operation.sourceWallet.publicKey,
        destination: body.destination,
        counterpartyAccountId: counterpartyAccount ? counterpartyAccount.id : null,
        // Named tokenMint: a bare "token" key is scrubbed as a credential by
        // the audit redaction policy, and a mint address is not a secret.
        tokenMint: operation.token,
        amount: operation.amount,
      },
    });
  } catch (error) {
    // Nothing was broadcast, but the processing row is already durable and an
    // idempotent retry would replay it as if it had executed. Settle it failed
    // so the ledger refusal cannot mint an unaudited, replayable transfer; an
    // off-ramp deposit goes back to awaiting it instead.
    if (await releaseUnsentRampDeposit(c, transfer, error)) throw error;
    await failUnauditedTransfer(c, transfer, execution.kind === "transfer_proposer", error);
    throw error;
  }
  if (execution.kind === "transfer_proposer")
    return executeProposedTransfer(c, transfer, execution.proposer, auditService, auditIntent);
  try {
    if (isNativePaymentToken(operation.token)) {
      const solResult = await executeSolTransfer(
        c,
        operation.sourceWallet,
        operation.destinationAddress,
        operation.amount,
        submissionStore,
        landingStatus
      );
      const updated = resolveTransferUpdateResult(
        await updateTransferRecord(c, transfer, {
          status: landingStatus,
          signature: solResult.signature,
          slot: solResult.slot,
          blockTime: solResult.blockTime,
          // The sponsor pays the network fee, so the source wallet paid nothing (HOO-2614).
          fee: SPONSORED_WALLET_FEE_LAMPORTS,
          error: null,
        })
      );
      await completeTransferAudit(c, auditService, transfer, auditIntent, {
        metadata: { signature: solResult.signature, slot: solResult.slot?.toString() ?? null },
      });
      return success(c, { transfer: mapTransferRow(updated) });
    }

    const mintAddress = assertValidAddress(operation.token, "token");
    const result = await executeSplTransfer(
      c,
      operation.sourceWallet,
      operation.destinationAddress,
      mintAddress,
      operation.amount,
      submissionStore,
      rampClaim?.splSource,
      landingStatus
    );

    const updated = resolveTransferUpdateResult(
      await updateTransferRecord(c, transfer, {
        status: landingStatus,
        signature: result.signature,
        slot: result.slot,
        blockTime: result.blockTime,
        fee: SPONSORED_WALLET_FEE_LAMPORTS,
        error: null,
      })
    );
    await completeTransferAudit(c, auditService, transfer, auditIntent, {
      metadata: { signature: result.signature, slot: result.slot?.toString() ?? null },
    });

    return success(c, { transfer: mapTransferRow(updated) });
  } catch (error) {
    try {
      return await settleTransferExecutionFailure(
        c,
        transfer,
        submissionStore,
        error,
        (row) => ({ transfer: mapTransferRow(row) }),
        async (settled) => {
          // A concurrent writer (reconciliation, a replayed submission) already
          // proved the chain outcome; the intent resolves with that verdict
          // instead of dangling on an operation whose result is known.
          if (isSuccessfulPaymentTransferStatus(settled.status)) {
            await completeTransferAudit(c, auditService, transfer, auditIntent, {
              metadata: { signature: settled.signature, slot: settled.slot?.toString() ?? null },
            });
          }
        },
        { service: auditService, intent: auditIntent }
      );
    } catch (settledError) {
      await completeTransferAudit(c, auditService, transfer, auditIntent, {
        status: "failure",
        metadata: { error: error instanceof Error ? error.message : "Unknown transfer error" },
      });
      throw settledError;
    }
  }
}

/** In-memory equivalents of listTransfers' SQL filters, for merged rows. */
function transferRowMatchesFilters(
  row: TransferRow,
  filters: {
    search: string | undefined;
    counterpartyId: string | undefined;
    provider: string | undefined;
    statuses: readonly TransferStatus[] | undefined;
    token: string | undefined;
    direction: TransferDirection | undefined;
    types: ReadonlySet<TransferType> | undefined;
    from: string | undefined;
    to: string | undefined;
  }
): boolean {
  if (filters.search && !transferMatchesSearch(row, filters.search)) return false;
  if (filters.counterpartyId && row.counterparty_id !== filters.counterpartyId) return false;
  if (filters.provider && row.provider !== filters.provider) return false;
  if (filters.statuses && !filters.statuses.includes(row.status)) return false;
  if (filters.token && row.token !== filters.token) return false;
  if (filters.direction && row.direction !== filters.direction) return false;
  if (filters.types && !filters.types.has(row.type)) return false;
  if (filters.from && row.created_at < filters.from) return false;
  if (filters.to && row.created_at > filters.to) return false;
  return true;
}

/**
 * A read that can list deposits asks the deposit sync to record new ones (ADR 0015): one
 * statement that marks the project's wallets, or the named one, and reads no chain. `list` is
 * the plain list's filters; the live wallet read always asks.
 */
async function askForDeposits(
  c: AppContext,
  organizationId: string,
  custodyWalletId: string | undefined,
  list?: {
    types: ReadonlySet<TransferType>;
    statuses: readonly TransferStatus[] | undefined;
    provider: string | undefined;
  }
): Promise<void> {
  // A list no recorded movement can match has none to ask for: other types of transfer, a
  // provider's transfers, or statuses other than the `finalized` a movement is recorded at. A
  // counterparty filter can match one: a movement names the contact at the other side's address.
  // Sends signed outside SDP are recorded too, so either direction asks.
  if (
    list !== undefined &&
    (!list.types.has("transfer") ||
      list.provider !== undefined ||
      (list.statuses !== undefined && !list.statuses.includes(OBSERVED_DEPOSIT_STATUS)))
  ) {
    return;
  }
  await requestDepositSync(createDepositSyncsRepository(c.env), {
    organizationId,
    projectId: requireProjectId(c),
    custodyWalletId,
  });
}

interface ObservedTransferTarget {
  sourceAddress: string;
  custodyWalletId: string;
  resolvedWalletId: string;
  walletIdsByAddress: Map<string, string>;
}

function observedTransferTarget(wallet: CustodyWallet): ObservedTransferTarget {
  return {
    sourceAddress: wallet.publicKey,
    custodyWalletId: wallet.id,
    resolvedWalletId: wallet.walletId,
    walletIdsByAddress: new Map([[wallet.publicKey, wallet.walletId]]),
  };
}

/**
 * The read that shows each type of transfer row, as the unified feed asks
 * for each kind: a ramp or batch row is that module's record, so
 * `transfers.read` alone does not show it (HOO-2099).
 */
const TRANSFER_TYPE_READ_ACTIONS = {
  transfer: "transfers.read",
  transfer_batch: "transfer_batches.read",
  onramp: "onramp.read",
  offramp: "offramp.read",
} as const satisfies Record<TransferType, Action>;

/**
 * Whether this deployment discloses transfers of `type`: a ramp transfer only
 * while the release channel runs Ramps (APE SOLA9-698).
 */
function isTransferTypeInChannel(c: AppContext, type: TransferType): boolean {
  return !isRampTransferType(type) || isModuleInChannel(c, "ramps");
}

/**
 * The transfer types this caller may list: an explicitly requested type it
 * cannot read, or whose module the release channel leaves out, is refused; a
 * category or the default set is narrowed to what it can read.
 */
function readableTransferTypes(
  c: AppContext,
  requested: readonly TransferType[] | undefined,
  candidates: readonly TransferType[]
): TransferType[] {
  if ((requested ?? []).some((type) => !isTransferTypeInChannel(c, type))) {
    assertModuleInChannel(c, "ramps");
  }
  const unreadable = (requested ?? []).find(
    (type) => !callerMayPerform(c, TRANSFER_TYPE_READ_ACTIONS[type])
  );
  if (unreadable) {
    const action = TRANSFER_TYPE_READ_ACTIONS[unreadable];
    throw missingAction(action);
  }
  return candidates.filter(
    (type) =>
      isTransferTypeInChannel(c, type) && callerMayPerform(c, TRANSFER_TYPE_READ_ACTIONS[type])
  );
}

export async function listTransfers(c: AppContext) {
  const auth = getAuth(c);
  const query = listTransfersQuerySchema.safeParse(c.req.query());
  if (!query.success) throw badRequestQuery();
  const {
    page,
    pageSize,
    custodyWalletId,
    search,
    token,
    direction,
    status: statuses,
    category,
    type: requestedTypes,
    counterpartyId,
    provider,
    providerReference,
    from,
    to,
    includeObserved,
    sortBy,
    sortDirection,
  } = query.data;
  const repo = getPaymentsRepository(c);
  const offset = (page - 1) * pageSize;
  const categoryTypes =
    category === "wallet"
      ? WALLET_TRANSFER_TYPES
      : category === "ramp"
        ? RAMP_TRANSFER_TYPES
        : undefined;
  if (
    requestedTypes &&
    categoryTypes &&
    requestedTypes.some((type) => !categoryTypes.includes(type as never))
  ) {
    throw badRequest("type must match the requested transfer category");
  }
  if (category === "ramp") {
    assertModuleInChannel(c, "ramps");
  }
  const transferTypes = readableTransferTypes(
    c,
    requestedTypes,
    requestedTypes ?? categoryTypes ?? PAYMENT_TRANSFER_TYPES
  );
  // Nothing readable is an empty page, never an absent filter: the
  // repository reads an empty type list as no condition at all.
  if (transferTypes.length === 0) {
    return paginated(c, [], { total: 0, page, pageSize });
  }
  const transferTypeSet = new Set<TransferType>(transferTypes);
  // Rows store mints, so a symbol or native-SOL filter must be normalized to
  // the same canonical mint before either the in-memory or SQL comparison.
  const tokenFilter = token ? normalizePaymentToken(token) : undefined;
  const hasProvider = provider !== undefined;
  const hasProviderReference = providerReference !== undefined;
  const hasExactProviderReference = hasProvider && hasProviderReference;

  let exactWallet: CustodyWallet | null = null;
  if (custodyWalletId) {
    if (includeObserved) {
      const scope = await resolveScope(c);
      exactWallet = resolveWalletByCustodyWalletId(scope.wallets, custodyWalletId);
    }
  }

  if (includeObserved && !exactWallet) {
    throw badRequest("custodyWalletId is required when includeObserved=true");
  }

  if (hasProviderReference && !hasProvider) {
    throw badRequest("provider is required for provider reference lookup");
  }

  let transferRows: TransferRow[];
  let total: number;

  // On-chain history is opt-in and always anchored to one exact wallet row.
  const observedTarget =
    exactWallet && includeObserved && !hasExactProviderReference
      ? observedTransferTarget(exactWallet)
      : null;

  if (observedTarget) {
    // On-chain path: fetch signatures for the wallet address on the project's cluster, then
    // cross-reference with our DB. Append pending/processing/failed from DB (not on-chain yet).
    //
    // TODO: Replace getSignaturesForAddress with a dedicated indexer for production use.

    // Metered per tenant and actor, failing closed: this path fans out to the
    // billed RPC and must not run unmetered through a limiter outage.
    await enforceMeteredQuota(c, { name: "observed-transfers", actorMax: 30, orgMax: 120 });
    await askForDeposits(c, auth.organizationId, observedTarget.custodyWalletId);

    const {
      sourceAddress,
      custodyWalletId: observedCustodyWalletId,
      resolvedWalletId,
      walletIdsByAddress,
    } = observedTarget;

    // 1. Fetch on-chain signature history.
    // The owner-address history, the wallet's token accounts, and the persisted
    // ledger query are independent reads, so they start together instead of
    // paying each round-trip serially; only the token-account signature sweeps
    // below need to wait for the token accounts.
    const historyRpc = createClusterHistoryRpc();
    const ownerAddress = address(sourceAddress);
    const historyLimit = Math.min(pageSize * 5, 200);
    const signatureSearchAddresses: Address[] = [ownerAddress];

    const [ownerSignatures, tokenAccountAddresses] = await Promise.all([
      getSignaturesForAddress(historyRpc, ownerAddress, {
        limit: historyLimit,
        commitment: "confirmed",
      }),
      resolveWalletTokenAccountAddresses(c, historyRpc, ownerAddress, resolvedWalletId),
    ]);

    for (const tokenAccountAddress of tokenAccountAddresses) {
      walletIdsByAddress.set(tokenAccountAddress, resolvedWalletId);

      if (
        signatureSearchAddresses.length <= MAX_TOKEN_ACCOUNT_SIGNATURE_LOOKUPS &&
        !signatureSearchAddresses.some(
          (searchAddress) => String(searchAddress) === String(tokenAccountAddress)
        )
      ) {
        signatureSearchAddresses.push(tokenAccountAddress);
      }
    }

    if (tokenAccountAddresses.length > MAX_TOKEN_ACCOUNT_SIGNATURE_LOOKUPS) {
      getLogger().info(
        {
          event: "sdp_api_signature_search_truncated",
          wallet_id: resolvedWalletId,
          token_accounts: tokenAccountAddresses.length,
          searched: signatureSearchAddresses.length - 1,
        },
        "Token-account signature search truncated to cap"
      );
    }

    const tokenAccountSignatureResults = await mapSettledWithConcurrency(
      signatureSearchAddresses.slice(1),
      SIGNATURE_HISTORY_LOOKUP_CONCURRENCY,
      (searchAddress) =>
        getSignaturesForAddress(historyRpc, searchAddress, {
          limit: historyLimit,
          commitment: "confirmed",
        })
    );
    const tokenAccountSignatures = tokenAccountSignatureResults.flatMap((result) =>
      result.status === "fulfilled" ? result.value : []
    );
    const onChainSigs = dedupeSignatureHistory(
      [...ownerSignatures, ...tokenAccountSignatures],
      historyLimit
    );
    const sigStrings = onChainSigs.map((s) => String(s.signature));

    // 2. Read the exact persisted ledger and look up every observed signature in one snapshot,
    // so a deposit the sync commits meanwhile is in both reads or neither: never hidden from
    // the synthetic rows while missing from the page. Fetching the first N persisted rows is
    // sufficient for page N after observed rows are merged: observations can only push
    // persisted rows later in the combined ordering. A persisted exact row remains
    // authoritative even when it falls outside the requested page or filters.
    const { persistedResult, persistedSignatureRows } = await getDb(c.env).transaction(
      async (tx) => {
        await tx.queryMany("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        const snapshot = createPostgresPaymentsRepository(tx, getRequestTenantScope(c));
        return {
          persistedResult: await snapshot.listTransfers({
            organizationId: auth.organizationId,
            projectId: requireProjectId(c),
            custodyWalletId: observedCustodyWalletId,
            counterpartyId,
            search,
            token: tokenFilter,
            direction,
            statuses,
            types: transferTypes,
            provider,
            createdAtFrom: from,
            createdAtTo: to,
            sortBy,
            sortDirection,
            limit: offset + pageSize,
            offset: 0,
          }),
          persistedSignatureRows: await snapshot.listTransfersBySignatures({
            signatures: sigStrings,
            organizationId: auth.organizationId,
            projectId: requireProjectId(c),
          }),
        };
      }
    );
    // A movement into or out of this address may be recorded through a twin wallet at the same
    // address. A move from this wallet into another of the project's is that wallet's row, not
    // listed here, so its live leg stays.
    const scopedPersistedSignatureRows = persistedSignatureRows.filter(
      (row) =>
        row.custody_wallet_id === observedCustodyWalletId ||
        (row.recorded_movement !== null &&
          (row.direction === "inbound"
            ? row.destination_address === sourceAddress
            : row.source_address === sourceAddress))
    );

    // A transfer SDP made owns its whole transaction. A recorded movement (a deposit, or a
    // payment request settled at its instruction) is one instruction of it, so the live read
    // still shows the transaction's other movements, an outbound leg included.
    const operationSignatures = new Set(
      scopedPersistedSignatureRows
        .filter((row) => row.recorded_movement === null)
        .map((row) => row.signature)
        .filter((rowSignature): rowSignature is string => Boolean(rowSignature))
    );
    const recordedMovements = new Set(
      scopedPersistedSignatureRows.flatMap((row) =>
        row.recorded_movement === null || row.signature === null
          ? []
          : [recordedMovementKey(row.signature, row.recorded_movement)]
      )
    );
    const missingObservedSignatures = onChainSigs.filter(
      (signatureInfo) => !operationSignatures.has(String(signatureInfo.signature))
    );
    const observedMovements = await buildObservedMovementsForSignatures(missingObservedSignatures, {
      organizationId: auth.organizationId,
      projectId: requireProjectId(c),
      walletIdsByAddress,
    });
    const observedRows = observedMovements
      .filter(
        ({ row, position }) =>
          !(row.signature !== null && recordedMovements.has(`${row.signature} ${position}`))
      )
      .map(({ row }) => row);

    // 4. Filter only synthetic observations; the repository already applied
    // the same filters to the authoritative exact ledger.
    const filteredObservedRows = observedRows.filter((row) =>
      transferRowMatchesFilters(row, {
        search,
        counterpartyId,
        provider,
        statuses,
        token: tokenFilter,
        direction,
        types: transferTypeSet,
        from,
        to,
      })
    );

    // 5. Merge the exact ledger with only missing observations, then paginate.
    const merged = [...persistedResult.rows, ...filteredObservedRows].sort((left, right) =>
      compareTransferRows(left, right, sortBy, sortDirection)
    );

    total = persistedResult.total + filteredObservedRows.length;
    transferRows = merged.slice(offset, offset + pageSize);
  } else {
    await askForDeposits(c, auth.organizationId, custodyWalletId, {
      types: transferTypeSet,
      statuses,
      provider,
    });
    // DB-only path: exact rows are filtered by the canonical SDP Wallet ID.
    const queryStartedAt = performance.now();
    const result = await repo.listTransfers({
      organizationId: auth.organizationId,
      projectId: requireProjectId(c),
      custodyWalletId,
      counterpartyId,
      search,
      token: tokenFilter,
      direction,
      statuses,
      types: transferTypes,
      provider,
      providerReference,
      createdAtFrom: from,
      createdAtTo: to,
      sortBy,
      sortDirection,
      limit: pageSize,
      offset,
    });
    c.header("Server-Timing", `db;dur=${(performance.now() - queryStartedAt).toFixed(1)}`, {
      append: true,
    });
    total = result.total;
    transferRows = result.rows;
  }

  // Reconcile only a bounded slice; independent reads share a 15s durable poll claim.
  const pending = transferRows
    .filter((row) => isFireblocksTransfer(row) && row.status === "processing")
    .slice(0, 4);
  const ledger = requestProposalLedger(c);
  const refreshed = await mapSettledWithConcurrency(pending, 4, (row) =>
    refreshFireblocksTransfer(c.env, ledger, row)
  );
  const byId = new Map(
    refreshed.flatMap((result) =>
      result.status === "fulfilled" ? [[result.value.id, result.value] as const] : []
    )
  );
  transferRows = transferRows.map((row) => byId.get(row.id) ?? row);
  const transfers = transferRows.map(mapTransferRow);
  return paginated(c, transfers, { total, page, pageSize });
}

export async function getTransfer(c: AppContext) {
  const auth = getAuth(c);
  const params = transferIdParamsSchema.safeParse(c.req.param());
  const repo = getPaymentsRepository(c);

  if (!params.success) throw badRequest("Transfer ID is required");

  const row = await repo.getTransferById({
    transferId: params.data.transferId,
    organizationId: auth.organizationId,
    projectId: requireProjectId(c),
  });

  // A row of a module the caller cannot read, or the release channel leaves out, is not disclosed.
  if (
    !row ||
    !isTransferTypeInChannel(c, row.type) ||
    !callerMayPerform(c, TRANSFER_TYPE_READ_ACTIONS[row.type])
  ) {
    throw notFound("Transfer");
  }

  const refreshed = await refreshFireblocksTransfer(c.env, requestProposalLedger(c), row);
  return success(c, { transfer: mapTransferRow(refreshed) });
}

/** A recorded movement as `<signature> <position>`, the position as `flattenParsedInstructions` writes it. */
function recordedMovementKey(signature: string, movement: RecordedMovement): string {
  return movement.inner_instruction_index === null
    ? `${signature} ${movement.instruction_index}`
    : `${signature} ${movement.instruction_index}.${movement.inner_instruction_index}`;
}
